
import * as cdk from 'aws-cdk-lib';
import { InfrastructureStack } from '../lib/infrastructure-stack';

const app = new cdk.App();

const account = '970478134604';

// Staging environment: Ohio (us-east-2)
// Creates application infrastructure and the release artifact bucket.
new InfrastructureStack(app, 'StagingStack', {
  env: {
    account,
    region: 'us-east-2',
  },
  createArtifactBucket: true,
});

// Production environment: Oregon (us-west-2)
// Creates application infrastructure and the production deployment project.
new InfrastructureStack(app, 'ProductionStack', {
  env: {
    account,
    region: 'us-west-2',
  },
  enableProductionDeployment: true,
  stagingArtifactBucketName:
    'stagingstack-releaseartifactsbucket61954855-wvyd3wl61v7z',
});
