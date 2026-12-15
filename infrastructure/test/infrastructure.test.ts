import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { load as parseYaml } from 'js-yaml';
import { InfrastructureStack } from '../lib/infrastructure-stack';

const ACCOUNT = '970478134604';

const STAGING_BUCKET =
  'stagingstack-releaseartifactsbucket61954855-wvyd3wl61v7z';

describe('InfrastructureStack', () => {
  test('creates a DynamoDB table with on-demand billing', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'TestStack', {
      env: { account: ACCOUNT, region: 'us-east-2' },
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        {
          AttributeName: 'id',
          KeyType: 'HASH',
        },
      ],
    });
  });

  test('creates the Lambda function using Node.js 22', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'TestStack', {
      env: { account: ACCOUNT, region: 'us-east-2' },
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Handler: 'index.handler',
    });
  });

  test('creates an AppSync GraphQL API with API key authorization', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'TestStack', {
      env: { account: ACCOUNT, region: 'us-east-2' },
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::AppSync::GraphQLApi', {
      AuthenticationType: 'API_KEY',
      XrayEnabled: true,
    });
  });

  test('creates a versioned private artifact bucket when enabled', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'StagingTestStack', {
      env: { account: ACCOUNT, region: 'us-east-2' },
      createArtifactBucket: true,
    });

    const template = Template.fromStack(stack);

    // Staging creates the release artifact bucket and private UI bucket.
    template.resourceCountIs('AWS::S3::Bucket', 2);

    template.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: {
        Status: 'Enabled',
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          {
            ServerSideEncryptionByDefault: {
              SSEAlgorithm: 'AES256',
            },
          },
        ],
      },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
  });

  test('creates the staging last-passed SSM parameter when enabled', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'StagingTestStack', {
      env: { account: ACCOUNT, region: 'us-east-2' },
      createArtifactBucket: true,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/remitos/staging/releases/last-passed',
      Type: 'String',
      Value:
        '{"status":"NOT_APPROVED","reason":"No staging-passed release has been recorded yet."}',
    });
  });

  test('creates a GitHub Actions runner for the staging repository', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'StagingTestStack', {
      env: { account: ACCOUNT, region: 'us-east-2' },
      createArtifactBucket: true,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::CodeBuild::Project', {
      Name: 'remitos-staging',
      Source: {
        Type: 'GITHUB',
        Location:
          'https://github.com/sirfrajendra/aws-serverless-cicd-demo',
        BuildSpec: '',
      },
      Artifacts: {
        Type: 'NO_ARTIFACTS',
      },
      Triggers: {
        Webhook: true,
        FilterGroups: Match.arrayWith([
          Match.arrayWith([
            Match.objectLike({
              Type: 'EVENT',
              Pattern: 'WORKFLOW_JOB_QUEUED',
            }),
          ]),
        ]),
      },
    });
  });

  test('creates a dedicated staging runner IAM role', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'StagingTestStack', {
      env: { account: ACCOUNT, region: 'us-east-2' },
      createArtifactBucket: true,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'codebuild-remitos-staging-runner-role',
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Allow',
            Principal: {
              Service: 'codebuild.amazonaws.com',
            },
            Action: 'sts:AssumeRole',
          }),
        ]),
      },
    });
  });

  test('grants the staging runner scoped CloudFront invalidation permissions', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'StagingTestStack', {
      env: { account: ACCOUNT, region: 'us-east-2' },
      createArtifactBucket: true,
    });

    const template = Template.fromStack(stack);
    const policies = template.findResources('AWS::IAM::Policy');

    const statements = Object.values(policies).flatMap(
      (policy: any) =>
        policy.Properties.PolicyDocument.Statement,
    );

    const matchingStatement = statements.find(
      (statement: any) => {
        const actions = Array.isArray(statement.Action)
          ? statement.Action
          : [statement.Action];

        const resource = JSON.stringify(statement.Resource);

        return (
          statement.Effect === 'Allow' &&
          actions.includes('cloudfront:CreateInvalidation') &&
          actions.includes('cloudfront:GetInvalidation') &&
          resource.includes('distribution/') &&
          resource.includes('StagingUiDistribution') &&
          !resource.includes('*')
        );
      },
    );

    expect(matchingStatement).toBeDefined();
  });

  test('does not create staging resources in production when staging is disabled', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'ProductionTestStack', {
      env: { account: ACCOUNT, region: 'us-west-2' },
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::S3::Bucket', 0);
    template.resourceCountIs('AWS::SSM::Parameter', 0);
    template.resourceCountIs('AWS::CodeBuild::Project', 0);
  });

  test('creates a production CodeBuild project with no GitHub source', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'ProductionTestStack', {
      env: { account: ACCOUNT, region: 'us-west-2' },
      enableProductionDeployment: true,
      stagingArtifactBucketName: STAGING_BUCKET,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::CodeBuild::Project', {
      Name: 'remitos-production',
      Source: {
        Type: 'NO_SOURCE',
      },
      Artifacts: {
        Type: 'NO_ARTIFACTS',
      },
      Environment: {
        ComputeType: 'BUILD_GENERAL1_SMALL',
        Type: 'LINUX_CONTAINER',
        Image: 'aws/codebuild/amazonlinux-x86_64-standard:6.0',
      },
    });
  });

  test('creates a dedicated production deployment IAM role', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'ProductionTestStack', {
      env: { account: ACCOUNT, region: 'us-west-2' },
      enableProductionDeployment: true,
      stagingArtifactBucketName: STAGING_BUCKET,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'codebuild-remitos-production-deploy-role',
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Allow',
            Principal: {
              Service: 'codebuild.amazonaws.com',
            },
            Action: 'sts:AssumeRole',
          }),
        ]),
      },
    });
  });

  // Verify that production can invalidate only its own CloudFront distribution.
  test('grants the production role scoped CloudFront invalidation permissions', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'ProductionTestStack', {
      env: { account: ACCOUNT, region: 'us-west-2' },
      enableProductionDeployment: true,
      stagingArtifactBucketName: STAGING_BUCKET,
    });

    const template = Template.fromStack(stack);
    const policies = template.findResources('AWS::IAM::Policy');

    const statements = Object.values(policies).flatMap(
      (policy: any) =>
        policy.Properties.PolicyDocument.Statement,
    );

    const matchingStatement = statements.find(
      (statement: any) => {
        const actions = Array.isArray(statement.Action)
          ? statement.Action
          : [statement.Action];

        const resource = JSON.stringify(statement.Resource);

        return (
          statement.Effect === 'Allow' &&
          actions.includes('cloudfront:CreateInvalidation') &&
          actions.includes('cloudfront:GetInvalidation') &&
          resource.includes('distribution/') &&
          resource.includes('ProductionUiDistribution') &&
          !resource.includes('*') &&
          resource.includes(ACCOUNT)
        );
      },
    );

    expect(matchingStatement).toBeDefined();
  });

  test('production role can read only approved staging release parameters', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'ProductionTestStack', {
      env: { account: ACCOUNT, region: 'us-west-2' },
      enableProductionDeployment: true,
      stagingArtifactBucketName: STAGING_BUCKET,
    });

    const template = Template.fromStack(stack);

    const policies = template.findResources('AWS::IAM::Policy');

    const statements = Object.values(policies).flatMap(
      (policy: any) =>
        policy.Properties.PolicyDocument.Statement,
    );

    const expectedParameterArns = [
      'arn:aws:ssm:us-east-2:970478134604:parameter/remitos/staging/releases/last-passed',
      'arn:aws:ssm:us-east-2:970478134604:parameter/remitos/staging/releases/branches/Release-*/last-passed',
    ];

    const matchingStatement = statements.find((statement: any) => {
      const resources = Array.isArray(statement.Resource)
        ? statement.Resource
        : [statement.Resource];

      const actions = Array.isArray(statement.Action)
        ? statement.Action
        : [statement.Action];

      return (
        statement.Effect === 'Allow' &&
        actions.includes('ssm:GetParameter') &&
        resources.length === expectedParameterArns.length &&
        expectedParameterArns.every((arn) => resources.includes(arn))
      );
    });

    expect(matchingStatement).toBeDefined();
  });

  test('production role can read only objects from the staging artifact bucket', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'ProductionTestStack', {
      env: { account: ACCOUNT, region: 'us-west-2' },
      enableProductionDeployment: true,
      stagingArtifactBucketName: STAGING_BUCKET,
    });

    const template = Template.fromStack(stack);

    const policies = template.findResources('AWS::IAM::Policy');

    const statements = Object.values(policies).flatMap(
      (policy: any) =>
        policy.Properties.PolicyDocument.Statement,
    );

    const matchingStatement = statements.find(
      (statement: any) => {
        const actions = Array.isArray(statement.Action)
          ? statement.Action
          : [statement.Action];

        return (
          statement.Effect === 'Allow' &&
          actions.includes('s3:GetObject') &&
          actions.includes('s3:GetObjectVersion') &&
          statement.Resource ===
            `arn:aws:s3:::${STAGING_BUCKET}/*`
        );
      },
    );

    expect(matchingStatement).toBeDefined();
  });

  test('production build specification validates and verifies the release artifact', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'ProductionTestStack', {
      env: { account: ACCOUNT, region: 'us-west-2' },
      enableProductionDeployment: true,
      stagingArtifactBucketName: STAGING_BUCKET,
    });

    const template = Template.fromStack(stack);

    const projects = template.findResources(
      'AWS::CodeBuild::Project',
    );

    const productionProject = Object.values(projects).find(
      (project: any) =>
        project.Properties.Name === 'remitos-production',
    ) as any;

    expect(productionProject).toBeDefined();

    const buildSpec =
      productionProject.Properties.Source.BuildSpec;

    expect(buildSpec).toContain('aws ssm get-parameter');
    expect(buildSpec).toContain('PASS');
    expect(buildSpec).toContain('s3api get-object');
    expect(buildSpec).toContain('--version-id');
    expect(buildSpec).toContain('sha256sum --check');
    expect(buildSpec).toContain('cdk deploy ProductionStack');
    expect(buildSpec).toContain('aws-cdk@2.1149.0');

    // Parse the actual BuildSpec YAML.
    const parsedBuildSpec = parseYaml(buildSpec) as {
      version: number;
      phases: {
        install: {
          commands: string[];
        };
        build: {
          commands: string[];
        };
      };
    };

    // Verify the YAML structure.
    expect(parsedBuildSpec.version).toBe(0.2);
    expect(Object.keys(parsedBuildSpec.phases)).toEqual([
      'install',
      'build',
    ]);

    // Verify the installation command.
    expect(parsedBuildSpec.phases.install.commands).toContain(
      'npm install --global aws-cdk@2.1149.0',
    );

    // Verify the production deployment commands.
    const commands = parsedBuildSpec.phases.build.commands.join('\n');

    expect(commands).toContain('aws ssm get-parameter');
    expect(commands).toContain(
      'Staging backend and frontend release record validation passed',
    );
    expect(commands).toContain('s3api get-object');
    expect(commands).toContain('--version-id');
    expect(commands).toContain('sha256sum --check');
    expect(commands).toContain('cdk deploy ProductionStack');
  });
});