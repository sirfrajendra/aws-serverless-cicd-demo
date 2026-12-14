
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as path from 'node:path';

interface InfrastructureStackProps extends cdk.StackProps {
  createArtifactBucket?: boolean;
}

export class InfrastructureStack extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props?: InfrastructureStackProps,
  ) {
    super(scope, id, props);

    // DynamoDB table for application tasks.
    const taskTable = new dynamodb.Table(this, 'TasksTable', {
      partitionKey: {
        name: 'id',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // CloudWatch log group for the Lambda function.
    const taskLogGroup = new logs.LogGroup(this, 'TasksHandlerLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Lambda function for task operations.
    const taskHandler = new nodejs.NodejsFunction(this, 'TasksHandler', {
      runtime: lambda.Runtime.NODEJS_22_X,
      entry: path.join(
        __dirname,
        '../../application/backend/src/handler.ts',
      ),
      projectRoot: path.join(__dirname, '../..'),
      handler: 'handler',
      logGroup: taskLogGroup,
      environment: {
        TABLE_NAME: taskTable.tableName,
      },
      bundling: {
        minify: true,
        sourceMap: true,
      },
    });

    // Allow Lambda to read and write task records.
    taskTable.grantReadWriteData(taskHandler);

    // AppSync GraphQL API.
    const api = new appsync.GraphqlApi(this, 'TasksApi', {
      name: `${id}-tasks-api`,
      definition: appsync.Definition.fromFile(
        path.join(
          __dirname,
          '../../application/backend/schema/schema.graphql',
        ),
      ),
      authorizationConfig: {
        defaultAuthorization: {
          authorizationType: appsync.AuthorizationType.API_KEY,
        },
      },
      xrayEnabled: true,
    });

    // Connect AppSync to Lambda.
    const lambdaDataSource = api.addLambdaDataSource(
      'TasksLambdaDataSource',
      taskHandler,
    );

    const fields = [
      'createTask',
      'getTask',
      'listTasks',
      'updateTask',
      'deleteTask',
    ];

    for (const field of fields) {
      lambdaDataSource.createResolver(`Resolver-${field}`, {
        typeName:
          field === 'getTask' || field === 'listTasks'
            ? 'Query'
            : 'Mutation',
        fieldName: field,
      });
    }

    // Application outputs.
    new cdk.CfnOutput(this, 'GraphQLApiUrl', {
      value: api.graphqlUrl,
    });

    new cdk.CfnOutput(this, 'GraphQLApiKey', {
      value: api.apiKey ?? 'No API key generated',
    });

    new cdk.CfnOutput(this, 'TasksTableName', {
      value: taskTable.tableName,
    });

    // Staging-only release resources.
    if (props?.createArtifactBucket) {
      // Disposable, versioned release-artifact bucket.
      // All object versions are deleted when the stack is deleted.
      const artifactBucket = new s3.Bucket(this, 'ReleaseArtifactsBucket', {
        versioned: true,
        encryption: s3.BucketEncryption.S3_MANAGED,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        autoDeleteObjects: true,
      });

      new cdk.CfnOutput(this, 'ReleaseArtifactsBucketName', {
        value: artifactBucket.bucketName,
        description: 'S3 bucket for versioned staging release artifacts',
      });

      new cdk.CfnOutput(this, 'ReleaseArtifactsBucketArn', {
        value: artifactBucket.bucketArn,
        description: 'ARN of the staging release artifacts bucket',
      });

      // Initial state: no release has passed staging yet.
      const stagingApprovalParameter = new ssm.StringParameter(
        this,
        'StagingLastPassedArtifact',
        {
          parameterName: '/remitos/staging/releases/last-passed',
          description:
            'Metadata for the latest artifact that successfully passed staging',
          stringValue: JSON.stringify({
            status: 'NOT_APPROVED',
            reason: 'No staging-passed release has been recorded yet.',
          }),
          tier: ssm.ParameterTier.STANDARD,
        },
      );

      new cdk.CfnOutput(this, 'StagingApprovalParameterName', {
        value: stagingApprovalParameter.parameterName,
        description:
          'SSM parameter containing the latest staging-passed artifact',
      });

      new cdk.CfnOutput(this, 'StagingApprovalParameterArn', {
        value: stagingApprovalParameter.parameterArn,
        description:
          'ARN of the staging release approval parameter',
      });

      // Dedicated staging GitHub Actions runner role.
      // This role deliberately has no production deployment permissions.
      const runnerRole = new iam.Role(this, 'StagingRunnerRole', {
        roleName: 'codebuild-remitos-staging-runner-role',
        assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
        description:
          'Least-privilege service role for the RemitOS staging GitHub Actions runner',
      });

      // Allow the staging runner to upload release artifacts
      // to this staging artifact bucket only.
      artifactBucket.grantPut(runnerRole);

      // Allow the staging runner to update release metadata
      // parameters only within the staging release namespace.
      // This supports the default Release pointer and
      // separate Release/vX.Y maintenance branch records.
      runnerRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['ssm:PutParameter'],
          resources: [
            'arn:aws:ssm:us-east-2:970478134604:parameter/remitos/staging/releases/*',
          ],
        }),
      );

      // Permission to use the existing GitHub App connection.
      runnerRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            'codeconnections:GetConnection',
            'codeconnections:GetConnectionToken',
          ],
          resources: [
            'arn:aws:codeconnections:us-east-2:970478134604:connection/43b3300b-c43e-43c0-a366-ebfd5e52dc9a',
          ],
        }),
      );

      // Allow the staging runner to assume only the staging CDK roles.
      // No production deployment roles are included here.
      runnerRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['sts:AssumeRole'],
          resources: [
            'arn:aws:iam::970478134604:role/cdk-hnb659fds-deploy-role-970478134604-us-east-2',
            'arn:aws:iam::970478134604:role/cdk-hnb659fds-file-publishing-role-970478134604-us-east-2',
          ],
        }),
      );

      // Allow the staging runner to read outputs from StagingStack only.
      runnerRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['cloudformation:DescribeStacks'],
          resources: [
            'arn:aws:cloudformation:us-east-2:970478134604:stack/StagingStack/*',
          ],
        }),
      );

      // Dedicated disposable CloudWatch log group for the runner.
      const runnerLogGroup = new logs.LogGroup(this, 'StagingRunnerLogGroup', {
        logGroupName: '/aws/codebuild/remitos-staging',
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });

      runnerRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            'logs:CreateLogStream',
            'logs:PutLogEvents',
          ],
          resources: [
            `${runnerLogGroup.logGroupArn}:*`,
          ],
        }),
      );

      // CodeBuild-hosted GitHub Actions runner project.
      // The account-level GitHub source credential is reused.
      const runnerProject = new codebuild.CfnProject(
        this,
        'StagingGitHubActionsRunner',
        {
          name: 'remitos-staging',
          description:
            'CodeBuild-hosted GitHub Actions runner for RemitOS staging CI',
          serviceRole: runnerRole.roleArn,
          timeoutInMinutes: 60,
          concurrentBuildLimit: 5,
          artifacts: {
            type: 'NO_ARTIFACTS',
          },
          environment: {
            type: 'LINUX_CONTAINER',
            computeType: 'BUILD_GENERAL1_SMALL',
            image: 'aws/codebuild/amazonlinux-x86_64-standard:6.0',
            imagePullCredentialsType: 'CODEBUILD',
            privilegedMode: false,
          },
          source: {
            type: 'GITHUB',
            location:
              'https://github.com/sirfrajendra/aws-serverless-cicd-demo',
            buildSpec: '',
          },
          triggers: {
            webhook: true,
            filterGroups: [
              [
                {
                  type: 'EVENT',
                  pattern: 'WORKFLOW_JOB_QUEUED',
                },
              ],
            ],
          },
          logsConfig: {
            cloudWatchLogs: {
              status: 'ENABLED',
              groupName: runnerLogGroup.logGroupName,
            },
            s3Logs: {
              status: 'DISABLED',
            },
          },
          tags: [
            {
              key: 'Application',
              value: 'RemitOS',
            },
            {
              key: 'Environment',
              value: 'Staging',
            },
            {
              key: 'ManagedBy',
              value: 'CDK',
            },
          ],
        },
      );

      runnerProject.node.addDependency(runnerRole);
      runnerProject.node.addDependency(runnerLogGroup);

      // Runner outputs.
      new cdk.CfnOutput(this, 'StagingRunnerProjectName', {
        value: runnerProject.name!,
        description: 'CodeBuild GitHub Actions runner project name',
      });

      new cdk.CfnOutput(this, 'StagingRunnerProjectArn', {
        value: runnerProject.attrArn,
        description: 'CodeBuild GitHub Actions runner project ARN',
      });

      new cdk.CfnOutput(this, 'StagingRunnerRoleArn', {
        value: runnerRole.roleArn,
        description: 'IAM role used by the staging runner',
      });
    }
  }
}
