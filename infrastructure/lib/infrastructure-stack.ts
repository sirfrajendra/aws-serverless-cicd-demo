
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
  enableProductionDeployment?: boolean;
  stagingArtifactBucketName?: string;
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

    // ============================================================
    // STAGING-ONLY RELEASE RESOURCES
    // ============================================================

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
        description: 'ARN of the staging release approval parameter',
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
      // within the staging release namespace.
      runnerRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['ssm:PutParameter'],
          resources: [
            'arn:aws:ssm:us-east-2:970478134604:parameter/remitos/staging/releases/*',
          ],
        }),
      );

      // Permission to use the existing GitHub connection.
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

      // Allow the staging runner to assume only staging CDK roles.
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

      // Allow the staging runner to read StagingStack outputs only.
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
            { key: 'Application', value: 'RemitOS' },
            { key: 'Environment', value: 'Staging' },
            { key: 'ManagedBy', value: 'CDK' },
          ],
        },
      );

      runnerProject.node.addDependency(runnerRole);
      runnerProject.node.addDependency(runnerLogGroup);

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

    // ============================================================
    // PRODUCTION-ONLY DEPLOYMENT RESOURCES
    // ============================================================

    if (props?.enableProductionDeployment) {
      if (!props.stagingArtifactBucketName) {
        throw new Error(
          'stagingArtifactBucketName is required when production deployment is enabled.',
        );
      }

      if (cdk.Stack.of(this).region !== 'us-west-2') {
        throw new Error(
          'The RemitOS production deployment project must be deployed in us-west-2.',
        );
      }

      const stagingBucketName = props.stagingArtifactBucketName;
      const stagingReleaseParameterArn =
        'arn:aws:ssm:us-east-2:970478134604:parameter/remitos/staging/releases/last-passed';

      // Dedicated production deployment IAM role.
      // This role is assumed by CodeBuild, not by GitHub Actions.
      const productionRole = new iam.Role(this, 'ProductionDeploymentRole', {
        roleName: 'codebuild-remitos-production-deploy-role',
        assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
        description:
          'Dedicated CodeBuild service role for deploying staging-passed RemitOS releases to production',
      });

      // Read only the approved staging release record.
      productionRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['ssm:GetParameter'],
          resources: [stagingReleaseParameterArn],
        }),
      );

      // Read objects and exact object versions from the staging bucket only.
      productionRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['s3:GetBucketLocation'],
          resources: [`arn:aws:s3:::${stagingBucketName}`],
        }),
      );

      productionRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            's3:GetObject',
            's3:GetObjectVersion',
          ],
          resources: [`arn:aws:s3:::${stagingBucketName}/*`],
        }),
      );

      // Allow this production project to assume only the production
      // CDK deployment and file-publishing roles.
      productionRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['sts:AssumeRole'],
          resources: [
            'arn:aws:iam::970478134604:role/cdk-hnb659fds-deploy-role-970478134604-us-west-2',
            'arn:aws:iam::970478134604:role/cdk-hnb659fds-file-publishing-role-970478134604-us-west-2',
          ],
        }),
      );

      // Production deployment logs.
      const productionLogGroup = new logs.LogGroup(
        this,
        'ProductionDeploymentLogGroup',
        {
          logGroupName: '/aws/codebuild/remitos-production',
          retention: logs.RetentionDays.TWO_WEEKS,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        },
      );

      productionRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            'logs:CreateLogStream',
            'logs:PutLogEvents',
          ],
          resources: [
            `${productionLogGroup.logGroupArn}:*`,
          ],
        }),
      );

      // Production build specification.
      // Only the main Release branch can currently be promoted.
      // The exact S3 object version and SHA-256 are verified
      // before the production CDK deployment.
      const productionBuildSpec = [
        'version: 0.2',
        'phases:',
        '  install:',
        '    commands:',
        '      - npm install --global aws-cdk@2.1149.0',
        '  build:',
        '    commands:',
        '      - aws ssm get-parameter --region us-east-2 --name /remitos/staging/releases/last-passed --query Parameter.Value --output text > /tmp/remitos-release.json',
        '      - |',
        '        python3 - <<\'PY\'',
        '        import json',
        '        import os',
        '        import re',
        '        import sys',
        '        ',
        '        with open("/tmp/remitos-release.json", encoding="utf-8") as f:',
        '            d = json.load(f)',
        '        ',
        '        required = ["status", "bucket", "key", "versionId", "sha256", "gitCommit", "branch"]',
        '        missing = [k for k in required if not d.get(k)]',
        '        if missing:',
        '            sys.exit("Missing release fields: " + str(missing))',
        '        ',
        '        if d["status"] != "PASS":',
        '            sys.exit("Staging release is not PASS")',
        '        ',
        '        if d["bucket"] != os.environ["STAGING_ARTIFACT_BUCKET"]:',
        '            sys.exit("Unexpected artifact bucket")',
        '        ',
        '        if d["branch"] != "Release":',
        '            sys.exit("Only the Release branch can be promoted")',
        '        ',
        '        if not re.fullmatch(r"[0-9a-f]{64}", d["sha256"]):',
        '            sys.exit("Invalid SHA-256")',
        '        ',
        '        if not re.fullmatch(r"[0-9a-f]{40}", d["gitCommit"]):',
        '            sys.exit("Invalid commit SHA")',
        '        ',
        '        if not d["key"].startswith("releases/") or not re.fullmatch(r"[A-Za-z0-9/_+=.-]+", d["key"]):',
        '            sys.exit("Invalid artifact key")',
        '        ',
        '        if not re.fullmatch(r"[A-Za-z0-9._+-]+", d["versionId"]):',
        '            sys.exit("Invalid S3 version ID")',
        '        ',
        '        print("Staging release record validation passed")',
        '        PY',
        '      - export ARTIFACT_KEY=$(python3 -c "import json; print(json.load(open(\'/tmp/remitos-release.json\'))[\'key\'])")',
        '      - export ARTIFACT_VERSION_ID=$(python3 -c "import json; print(json.load(open(\'/tmp/remitos-release.json\'))[\'versionId\'])")',
        '      - export ARTIFACT_SHA256=$(python3 -c "import json; print(json.load(open(\'/tmp/remitos-release.json\'))[\'sha256\'])")',
        '      - mkdir -p /tmp/remitos-production-assembly',
        '      - aws s3api get-object --region us-east-2 --bucket "$STAGING_ARTIFACT_BUCKET" --key "$ARTIFACT_KEY" --version-id "$ARTIFACT_VERSION_ID" /tmp/remitos-cdk-assembly.zip',
        '      - echo "$ARTIFACT_SHA256  /tmp/remitos-cdk-assembly.zip" > /tmp/remitos-assembly.sha256',
        '      - sha256sum --check /tmp/remitos-assembly.sha256',
        '      - unzip -q /tmp/remitos-cdk-assembly.zip -d /tmp/remitos-production-assembly',
        '      - test -f /tmp/remitos-production-assembly/manifest.json',
        '      - test -f /tmp/remitos-production-assembly/ProductionStack.template.json',
        '      - cdk deploy ProductionStack --app /tmp/remitos-production-assembly --require-approval never',
      ].join('\n');

      // CodeBuild project has no GitHub source and no webhook.
      const productionProject = new codebuild.CfnProject(
        this,
        'ProductionDeploymentProject',
        {
          name: 'remitos-production',
          description:
            'Deploys only the latest verified staging-passed RemitOS release',
          serviceRole: productionRole.roleArn,
          timeoutInMinutes: 60,
          concurrentBuildLimit: 1,
          artifacts: {
            type: 'NO_ARTIFACTS',
          },
          environment: {
            type: 'LINUX_CONTAINER',
            computeType: 'BUILD_GENERAL1_SMALL',
            image: 'aws/codebuild/amazonlinux-x86_64-standard:6.0',
            imagePullCredentialsType: 'CODEBUILD',
            privilegedMode: false,
            environmentVariables: [
              {
                name: 'STAGING_ARTIFACT_BUCKET',
                value: stagingBucketName,
                type: 'PLAINTEXT',
              },
            ],
          },
          source: {
            type: 'NO_SOURCE',
            buildSpec: productionBuildSpec,
          },
          logsConfig: {
            cloudWatchLogs: {
              status: 'ENABLED',
              groupName: productionLogGroup.logGroupName,
            },
            s3Logs: {
              status: 'DISABLED',
            },
          },
          tags: [
            { key: 'Application', value: 'RemitOS' },
            { key: 'Environment', value: 'Production' },
            { key: 'ManagedBy', value: 'CDK' },
          ],
        },
      );

      productionProject.node.addDependency(productionRole);
      productionProject.node.addDependency(productionLogGroup);

      new cdk.CfnOutput(this, 'ProductionDeploymentProjectName', {
        value: productionProject.name!,
        description: 'CodeBuild project used for production deployments',
      });

      new cdk.CfnOutput(this, 'ProductionDeploymentProjectArn', {
        value: productionProject.attrArn,
        description: 'ARN of the production deployment CodeBuild project',
      });

      new cdk.CfnOutput(this, 'ProductionDeploymentRoleArn', {
        value: productionRole.roleArn,
        description: 'Dedicated IAM role for production deployment CodeBuild',
      });
    }
  }
}
