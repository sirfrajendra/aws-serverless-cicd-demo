
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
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

      // ----------------------------------------------------------
      // STAGING FRONTEND HOSTING
      // ----------------------------------------------------------

      // Private, versioned and disposable frontend bucket.
      const stagingUiBucket = new s3.Bucket(this, 'StagingUiBucket', {
        versioned: true,
        encryption: s3.BucketEncryption.S3_MANAGED,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        autoDeleteObjects: true,
      });

      // CloudFront distribution with private S3 origin using OAC.
      const stagingUiDistribution = new cloudfront.Distribution(
        this,
        'StagingUiDistribution',
        {
          defaultRootObject: 'index.html',
          defaultBehavior: {
            origin: origins.S3BucketOrigin.withOriginAccessControl(
              stagingUiBucket,
            ),
            viewerProtocolPolicy:
              cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
            cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          },
          errorResponses: [
            {
              httpStatus: 403,
              responseHttpStatus: 200,
              responsePagePath: '/index.html',
              ttl: cdk.Duration.seconds(0),
            },
            {
              httpStatus: 404,
              responseHttpStatus: 200,
              responsePagePath: '/index.html',
              ttl: cdk.Duration.seconds(0),
            },
          ],
          comment: 'RemitOS staging frontend distribution',
        },
      );

      new cdk.CfnOutput(this, 'StagingUiBucketName', {
        value: stagingUiBucket.bucketName,
        description: 'Private S3 bucket hosting the staging frontend',
      });

      new cdk.CfnOutput(this, 'StagingUiDistributionId', {
        value: stagingUiDistribution.distributionId,
        description: 'CloudFront distribution ID for staging frontend',
      });

      new cdk.CfnOutput(this, 'StagingUiDistributionDomainName', {
        value: stagingUiDistribution.distributionDomainName,
        description: 'CloudFront URL for the staging frontend',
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

      // Allow the staging runner to deploy frontend files
      // only to the staging UI bucket.
      runnerRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['s3:ListBucket'],
          resources: [stagingUiBucket.bucketArn],
        }),
      );

      runnerRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            's3:PutObject',
            's3:DeleteObject',
          ],
          resources: [stagingUiBucket.arnForObjects('*')],
        }),
      );

      // Allow creation and monitoring of invalidations
      // for the staging CloudFront distribution only.
      runnerRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            'cloudfront:CreateInvalidation',
            'cloudfront:GetInvalidation',
          ],
          resources: [
            `arn:aws:cloudfront::${cdk.Stack.of(this).account}:distribution/${stagingUiDistribution.distributionId}`,
          ],
        }),
      );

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

      // The production project can read the main release record
      // and the branch-specific records for Release/vX.Y.
      const stagingReleaseParameterArns = [
        'arn:aws:ssm:us-east-2:970478134604:parameter/remitos/staging/releases/last-passed',
        'arn:aws:ssm:us-east-2:970478134604:parameter/remitos/staging/releases/branches/Release-*/last-passed',
      ];

      // ----------------------------------------------------------
      // PRODUCTION FRONTEND HOSTING
      // ----------------------------------------------------------

      // Private, versioned and disposable production frontend bucket.
      const productionUiBucket = new s3.Bucket(this, 'ProductionUiBucket', {
        versioned: true,
        encryption: s3.BucketEncryption.S3_MANAGED,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        autoDeleteObjects: true,
      });

      // CloudFront distribution with private S3 origin using OAC.
      const productionUiDistribution = new cloudfront.Distribution(
        this,
        'ProductionUiDistribution',
        {
          defaultRootObject: 'index.html',
          defaultBehavior: {
            origin: origins.S3BucketOrigin.withOriginAccessControl(
              productionUiBucket,
            ),
            viewerProtocolPolicy:
              cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
            cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          },
          errorResponses: [
            {
              httpStatus: 403,
              responseHttpStatus: 200,
              responsePagePath: '/index.html',
              ttl: cdk.Duration.seconds(0),
            },
            {
              httpStatus: 404,
              responseHttpStatus: 200,
              responsePagePath: '/index.html',
              ttl: cdk.Duration.seconds(0),
            },
          ],
          comment: 'RemitOS production frontend distribution',
        },
      );

      new cdk.CfnOutput(this, 'ProductionUiBucketName', {
        value: productionUiBucket.bucketName,
        description: 'Private S3 bucket hosting the production frontend',
      });

      new cdk.CfnOutput(this, 'ProductionUiDistributionId', {
        value: productionUiDistribution.distributionId,
        description: 'CloudFront distribution ID for production frontend',
      });

      new cdk.CfnOutput(this, 'ProductionUiDistributionDomainName', {
        value: productionUiDistribution.distributionDomainName,
        description: 'CloudFront URL for the production frontend',
      });

      // Dedicated production deployment IAM role.
      // This role is assumed by CodeBuild, not by GitHub Actions.
      const productionRole = new iam.Role(this, 'ProductionDeploymentRole', {
        roleName: 'codebuild-remitos-production-deploy-role',
        assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
        description:
          'Dedicated CodeBuild service role for deploying staging-passed RemitOS releases to production',
      });

      // Read the main staging release record or an approved
      // branch-specific Release/vX.Y record.
      productionRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['ssm:GetParameter'],
          resources: stagingReleaseParameterArns,
        }),
      );

      // Read objects and exact object versions from the staging bucket only.
      // This covers both the CDK assembly and frontend build artifacts.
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

      // Allow production CodeBuild to deploy frontend files
      // only to the production UI bucket.
      productionRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['s3:ListBucket'],
          resources: [productionUiBucket.bucketArn],
        }),
      );

      productionRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            's3:PutObject',
            's3:DeleteObject',
          ],
          resources: [productionUiBucket.arnForObjects('*')],
        }),
      );

      // Allow creation and monitoring of invalidations
      // for the production distribution only.
      productionRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            'cloudfront:CreateInvalidation',
            'cloudfront:GetInvalidation',
          ],
          resources: [
            `arn:aws:cloudfront::${cdk.Stack.of(this).account}:distribution/${productionUiDistribution.distributionId}`,
          ],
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
      // The selected SSM parameter must match the release branch.
      // Both exact artifact versions and their SHA-256 hashes
      // are validated before production deployment begins.
      const productionBuildSpec = [
        'version: 0.2',
        'phases:',
        '  install:',
        '    commands:',
        '      - npm install --global aws-cdk@2.1149.0',
        '  build:',
        '    commands:',
        '      - test -n "$RELEASE_PARAMETER_NAME"',
        '      - aws ssm get-parameter --region us-east-2 --name "$RELEASE_PARAMETER_NAME" --query Parameter.Value --output text > /tmp/remitos-release.json',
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
        '        required = ["status", "bucket", "key", "versionId", "sha256", "gitCommit", "branch", "frontendBucket", "frontendKey", "frontendVersionId", "frontendSha256", "frontendGitCommit"]',
        '        missing = [k for k in required if not d.get(k)]',
        '        if missing:',
        '            sys.exit("Missing release fields: " + str(missing))',
        '        ',
        '        if d["status"] != "PASS":',
        '            sys.exit("Staging release is not PASS")',
        '        ',
        '        if d["bucket"] != os.environ["STAGING_ARTIFACT_BUCKET"] or d["frontendBucket"] != os.environ["STAGING_ARTIFACT_BUCKET"]:',
        '            sys.exit("Unexpected artifact bucket")',
        '        ',
        '        branch = d["branch"]',
        '        release_parameter = os.environ.get("RELEASE_PARAMETER_NAME", "")',
        '        main_parameter = "/remitos/staging/releases/last-passed"',
        '        branch_parameter_prefix = "/remitos/staging/releases/branches/"',
        '        ',
        '        if branch == "Release":',
        '            expected_parameter = main_parameter',
        '        elif re.fullmatch(r"Release/v[0-9]+\\.[0-9]+", branch):',
        '            branch_slug = branch.replace("/", "-")',
        '            expected_parameter = branch_parameter_prefix + branch_slug + "/last-passed"',
        '        else:',
        '            sys.exit("Unsupported release branch: " + branch)',
        '        ',
        '        if release_parameter != expected_parameter:',
        '            sys.exit("Selected SSM parameter does not match the release branch")',
        '        ',
        '        print("Selected release branch and SSM parameter match")',
        '        ',
        '        for field in ["sha256", "frontendSha256"]:',
        '            if not isinstance(d[field], str) or not re.fullmatch(r"[0-9a-f]{64}", d[field]):',
        '                sys.exit("Invalid SHA-256: " + field)',
        '        ',
        '        for field in ["gitCommit", "frontendGitCommit"]:',
        '            if not isinstance(d[field], str) or not re.fullmatch(r"[0-9a-f]{40}", d[field]):',
        '                sys.exit("Invalid commit SHA: " + field)',
        '        ',
        '        for field in ["key", "frontendKey"]:',
        '            if not isinstance(d[field], str) or not d[field].startswith("releases/") or not re.fullmatch(r"[A-Za-z0-9/_+=.-]+", d[field]):',
        '                sys.exit("Invalid artifact key: " + field)',
        '        ',
        '        for field in ["versionId", "frontendVersionId"]:',
        '            if not isinstance(d[field], str) or not d[field].strip():',
        '                sys.exit("Invalid or missing S3 version ID: " + field)',
        '        ',
        '        print("Staging backend and frontend release record validation passed")',
        '        PY',
        '      - export ARTIFACT_KEY=$(python3 -c "import json; print(json.load(open(\'/tmp/remitos-release.json\'))[\'key\'])")',
        '      - export ARTIFACT_VERSION_ID=$(python3 -c "import json; print(json.load(open(\'/tmp/remitos-release.json\'))[\'versionId\'])")',
        '      - export ARTIFACT_SHA256=$(python3 -c "import json; print(json.load(open(\'/tmp/remitos-release.json\'))[\'sha256\'])")',
        '      - export FRONTEND_KEY=$(python3 -c "import json; print(json.load(open(\'/tmp/remitos-release.json\'))[\'frontendKey\'])")',
        '      - export FRONTEND_VERSION_ID=$(python3 -c "import json; print(json.load(open(\'/tmp/remitos-release.json\'))[\'frontendVersionId\'])")',
        '      - export FRONTEND_SHA256=$(python3 -c "import json; print(json.load(open(\'/tmp/remitos-release.json\'))[\'frontendSha256\'])")',
        '      - mkdir -p /tmp/remitos-production-assembly /tmp/remitos-production-frontend',
        '      - aws s3api get-object --region us-east-2 --bucket "$STAGING_ARTIFACT_BUCKET" --key "$ARTIFACT_KEY" --version-id "$ARTIFACT_VERSION_ID" /tmp/remitos-cdk-assembly.zip',
        '      - aws s3api get-object --region us-east-2 --bucket "$STAGING_ARTIFACT_BUCKET" --key "$FRONTEND_KEY" --version-id "$FRONTEND_VERSION_ID" /tmp/remitos-frontend-dist.zip',
        '      - echo "$ARTIFACT_SHA256  /tmp/remitos-cdk-assembly.zip" > /tmp/remitos-assembly.sha256',
        '      - sha256sum --check /tmp/remitos-assembly.sha256',
        '      - echo "$FRONTEND_SHA256  /tmp/remitos-frontend-dist.zip" > /tmp/remitos-frontend.sha256',
        '      - sha256sum --check /tmp/remitos-frontend.sha256',
        '      - unzip -q /tmp/remitos-cdk-assembly.zip -d /tmp/remitos-production-assembly',
        '      - unzip -q /tmp/remitos-frontend-dist.zip -d /tmp/remitos-production-frontend',
        '      - test -f /tmp/remitos-production-assembly/manifest.json',
        '      - test -f /tmp/remitos-production-assembly/ProductionStack.template.json',
        '      - test -f /tmp/remitos-production-frontend/index.html',
        '      - cdk deploy ProductionStack --app /tmp/remitos-production-assembly --require-approval never',
        '      - aws s3 sync /tmp/remitos-production-frontend/ "s3://$PRODUCTION_UI_BUCKET/" --region us-west-2 --delete',
        '      - INVALIDATION_ID=$(aws cloudfront create-invalidation --distribution-id "$PRODUCTION_UI_DISTRIBUTION_ID" --paths "/*" --query "Invalidation.Id" --output text)',
        '      - aws cloudfront wait invalidation-completed --distribution-id "$PRODUCTION_UI_DISTRIBUTION_ID" --id "$INVALIDATION_ID"',
        '      - |',
        '        ATTEMPTS=0',
        '        until curl --fail --silent --show-error "https://${PRODUCTION_UI_DISTRIBUTION_DOMAIN}/" -o /tmp/remitos-production-index.html; do',
        '          ATTEMPTS=$((ATTEMPTS + 1))',
        '          if [ "$ATTEMPTS" -ge 30 ]; then',
        '            echo "Production frontend HTTPS smoke test failed after 30 attempts"',
        '            exit 1',
        '          fi',
        '          echo "Production frontend is not ready; retrying ($ATTEMPTS/30)"',
        '          sleep 10',
        '        done',
        '        if ! grep -qi "<!doctype html>" /tmp/remitos-production-index.html; then',
        '          echo "Production frontend response does not contain the expected HTML document"',
        '          exit 1',
        '        fi',
        '        echo "Production frontend HTTPS smoke test passed"',
      ].join('\n');

      // CodeBuild project has no GitHub source and no webhook.
      const productionProject = new codebuild.CfnProject(
        this,
        'ProductionDeploymentProject',
        {
          name: 'remitos-production',
          description:
            'Deploys a verified staging-passed RemitOS release selected by its SSM parameter',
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
                name: 'RELEASE_PARAMETER_NAME',
                value: '/remitos/staging/releases/last-passed',
                type: 'PLAINTEXT',
              },
              {
                name: 'STAGING_ARTIFACT_BUCKET',
                value: stagingBucketName,
                type: 'PLAINTEXT',
              },
              {
                name: 'PRODUCTION_UI_BUCKET',
                value: productionUiBucket.bucketName,
                type: 'PLAINTEXT',
              },
              {
                name: 'PRODUCTION_UI_DISTRIBUTION_ID',
                value: productionUiDistribution.distributionId,
                type: 'PLAINTEXT',
              },
              {
                name: 'PRODUCTION_UI_DISTRIBUTION_DOMAIN',
                value: productionUiDistribution.distributionDomainName,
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
        description: 'CodeBuild project ARN',
      });

      new cdk.CfnOutput(this, 'ProductionDeploymentRoleArn', {
        value: productionRole.roleArn,
        description: 'Dedicated IAM role for production deployment CodeBuild',
      });
    }
  }
}
