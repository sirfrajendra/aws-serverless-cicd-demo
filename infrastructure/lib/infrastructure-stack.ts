
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as path from 'node:path';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';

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

    // DynamoDB table for application tasks
    const taskTable = new dynamodb.Table(this, 'TasksTable', {
      partitionKey: {
        name: 'id',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // CloudWatch log group for the Lambda function
    const taskLogGroup = new logs.LogGroup(this, 'TasksHandlerLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Lambda function for task operations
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

    // Allow Lambda to read and write task records
    taskTable.grantReadWriteData(taskHandler);

    // AppSync GraphQL API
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

    // Connect AppSync to the Lambda function
    const lambdaDataSource = api.addLambdaDataSource(
      'TasksLambdaDataSource',
      taskHandler,
    );

    // Create GraphQL resolvers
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

    // Application outputs
    new cdk.CfnOutput(this, 'GraphQLApiUrl', {
      value: api.graphqlUrl,
    });

    new cdk.CfnOutput(this, 'GraphQLApiKey', {
      value: api.apiKey ?? 'No API key generated',
    });

    new cdk.CfnOutput(this, 'TasksTableName', {
      value: taskTable.tableName,
    });

    // Staging release artifact bucket (optional)
    if (props?.createArtifactBucket) {
      const artifactBucket = new s3.Bucket(this, 'ReleaseArtifactsBucket', {
        versioned: true,
        encryption: s3.BucketEncryption.S3_MANAGED,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });

      new cdk.CfnOutput(this, 'ReleaseArtifactsBucketName', {
        value: artifactBucket.bucketName,
        description: 'S3 bucket for versioned staging release artifacts',
      });

      new cdk.CfnOutput(this, 'ReleaseArtifactsBucketArn', {
        value: artifactBucket.bucketArn,
        description: 'ARN of the staging release artifacts bucket',
      });
    }
  }
}
