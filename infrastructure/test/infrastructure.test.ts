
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

  test('does not create an artifact bucket when disabled', () => {
    const app = new cdk.App();

    const stack = new InfrastructureStack(app, 'ProductionTestStack', {
      env: {
        account: '970478134604',
        region: 'us-west-2',
      },
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::S3::Bucket', 0);
  });
});
