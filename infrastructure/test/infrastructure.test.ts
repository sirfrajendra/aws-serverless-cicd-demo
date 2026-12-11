
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { InfrastructureStack } from '../lib/infrastructure-stack';

describe('InfrastructureStack', () => {
  test('creates a DynamoDB table with on-demand billing', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'TestStack', {
      env: {
        account: '970478134604',
        region: 'us-east-2',
      },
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
      env: {
        account: '970478134604',
        region: 'us-east-2',
      },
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
      env: {
        account: '970478134604',
        region: 'us-east-2',
      },
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::AppSync::GraphQLApi', {
      AuthenticationType: 'API_KEY',
    });
  });

  test('creates a versioned private artifact bucket when enabled', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'StagingTestStack', {
      env: {
        account: '970478134604',
        region: 'us-east-2',
      },
      createArtifactBucket: true,
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::S3::Bucket', 1);

    template.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: {
        Status: 'Enabled',
      },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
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
    });
  });

  test('creates the staging last-passed SSM parameter when enabled', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'StagingTestStack', {
      env: {
        account: '970478134604',
        region: 'us-east-2',
      },
      createArtifactBucket: true,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/remitos/staging/releases/last-passed',
      Type: 'String',
      Value: JSON.stringify({
        status: 'NOT_APPROVED',
        reason: 'No staging-passed release has been recorded yet.',
      }),
    });
  });

  test('creates a GitHub Actions runner for the staging repository', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'StagingTestStack', {
      env: {
        account: '970478134604',
        region: 'us-east-2',
      },
      createArtifactBucket: true,
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::CodeBuild::Project', 1);

    template.hasResourceProperties('AWS::CodeBuild::Project', {
      Name: 'remitos-staging',
      Artifacts: {
        Type: 'NO_ARTIFACTS',
      },
      Source: {
        Type: 'GITHUB',
        Location:
          'https://github.com/sirfrajendra/aws-serverless-cicd-demo',
        BuildSpec: '',
      },
      Environment: {
        Type: 'LINUX_CONTAINER',
        ComputeType: 'BUILD_GENERAL1_SMALL',
        Image: 'aws/codebuild/amazonlinux-x86_64-standard:6.0',
        PrivilegedMode: false,
      },
      Triggers: {
        Webhook: true,
        FilterGroups: [
          [
            {
              Type: 'EVENT',
              Pattern: 'WORKFLOW_JOB_QUEUED',
            },
          ],
        ],
      },
    });
  });

  test('creates a dedicated staging runner IAM role', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'StagingTestStack', {
      env: {
        account: '970478134604',
        region: 'us-east-2',
      },
      createArtifactBucket: true,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'codebuild-remitos-staging-runner-role',
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: 'sts:AssumeRole',
            Effect: 'Allow',
            Principal: {
              Service: 'codebuild.amazonaws.com',
            },
          },
        ],
      },
    });
  });

  test('does not create a runner or artifact resources in production', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'ProductionTestStack', {
      env: {
        account: '970478134604',
        region: 'us-west-2',
      },
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::S3::Bucket', 0);
    template.resourceCountIs('AWS::SSM::Parameter', 0);
    template.resourceCountIs('AWS::CodeBuild::Project', 0);
  });
});
