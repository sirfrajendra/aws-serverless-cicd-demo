# RemitOS CI/CD Architecture and Deployment Guide

## 1. Overview

RemitOS uses an AWS-based CI/CD architecture to automate application builds, testing, staging deployments, and controlled production releases.

The implementation follows the **RemitOS CI/CD Implementation Technical Decisions (ITD) v1.1**.

The architecture uses:

- GitHub for source code management.
- GitHub Actions for pipeline orchestration.
- AWS CodeBuild-managed GitHub Actions runners.
- AWS CDK for infrastructure as code.
- Amazon S3 for frontend hosting and versioned release artifacts.
- Amazon CloudFront for frontend content delivery.
- AWS Systems Manager Parameter Store for release metadata.
- AWS IAM Identity Center for workforce access and production approval.
- AWS CloudTrail for audit logging.

The central release principle is:

**Build once, validate in staging, and promote the exact same release artifacts to production.**

## 2. AWS Environments

The application is deployed into two separate AWS environments within the same AWS account.

| Configuration | Staging | Production |
|---|---|---|
| AWS Region | us-east-2 (Ohio) | us-west-2 (Oregon) |
| CloudFormation Stack | StagingStack | ProductionStack |
| Frontend Hosting | Private S3 + CloudFront | Private S3 + CloudFront |
| Backend | Lambda + AppSync | Lambda + AppSync |
| Database | DynamoDB | DynamoDB |
| Deployment | Automated staging pipeline | Controlled production promotion |

### Frontend URLs

**Staging**

https://d19megwzr8v3na.cloudfront.net/

**Production**

https://d3d9ic9huqerto.cloudfront.net/

Both environments use private S3 buckets. CloudFront accesses the buckets through Origin Access Control (OAC), so the buckets do not need public access.

## 3. Application Architecture

The application uses a serverless architecture.

### Frontend

- React with TypeScript.
- Built using Vite.
- Hosted in private Amazon S3 buckets.
- Delivered through Amazon CloudFront.
- HTTPS enforced.
- CloudFront cache invalidation performed during deployment.

### Backend

| AWS Service | Responsibility |
|---|---|
| AWS AppSync | GraphQL API |
| AWS Lambda | Backend application logic |
| Amazon DynamoDB | Application data storage |
| Amazon CloudWatch | Application and execution logs |

The GraphQL API supports the following operations:

- createTask
- getTask
- listTasks
- updateTask
- deleteTask

### Application Request Flow

React Frontend → Amazon CloudFront → Private S3

React Frontend → AWS AppSync → AWS Lambda → Amazon DynamoDB

## 4. CI/CD Infrastructure

### GitHub Repositories

The implementation uses two repositories:

- Backend and infrastructure: `aws-serverless-cicd-demo`
- Frontend: `serverless-ui`

The backend repository controls the unified release workflow.

The frontend repository's `Release` branch is cloned during the backend staging workflow. Frontend changes are therefore included in the unified release when the backend release workflow runs.

A frontend repository push alone does not trigger a production release.

### AWS CodeBuild Projects

Two CodeBuild projects support the delivery process.

| Project | Purpose |
|---|---|
| remitos-staging | Provides the CodeBuild-managed GitHub Actions runner |
| remitos-production | Promotes staging-passed release artifacts to production |

The staging runner uses AWS CodeConnections to connect with GitHub.

GitHub OIDC is not used.

### Release Artifact Storage

The staging environment maintains a versioned private S3 release artifact bucket.

Each successful release stores:

1. Backend CDK assembly ZIP.
2. Frontend distribution ZIP.
3. S3 object version IDs.
4. SHA-256 checksums.
5. Backend Git commit SHA.
6. Frontend Git commit SHA.
7. Release branch and workflow execution metadata.

This allows production to retrieve the exact artifacts that passed staging.

## 5. Staging Release Workflow

The staging pipeline is triggered by pushes to:

- `Release`
- `Release/vX.Y`

The pipeline performs the following steps:

1. Starts a CodeBuild-managed GitHub Actions runner.
2. Checks out the backend repository.
3. Clones the frontend repository's `Release` branch.
4. Installs dependencies.
5. Builds the backend application.
6. Runs automated tests.
7. Builds the frontend application.
8. Synthesizes CDK infrastructure templates.
9. Deploys `StagingStack` in us-east-2.
10. Runs a GraphQL API smoke test.
11. Deploys the frontend to the staging S3 bucket.
12. Invalidates the staging CloudFront distribution.
13. Runs an HTTPS frontend smoke test.
14. Packages the backend CDK assembly and frontend distribution.
15. Uploads both artifacts to versioned S3 storage.
16. Calculates SHA-256 checksums.
17. Records the successful release in Systems Manager Parameter Store.

### Staging Release Record

The primary release parameter is:

`/remitos/staging/releases/last-passed`

Version-specific release branches use separate parameters, for example:

`/remitos/staging/releases/branches/Release-v1.2/last-passed`

Only a successfully validated staging release should be eligible for production promotion.

## 6. Production Promotion Workflow

Production deployment is initiated by an authorized approver.

The production CodeBuild project is:

`remitos-production`

The project runs in us-west-2 and uses a dedicated IAM service role.

The production workflow performs the following steps:

1. Retrieves the staging-passed release record from Parameter Store.
2. Validates the release status.
3. Validates the release branch and selected parameter.
4. Validates backend and frontend artifact metadata.
5. Downloads the exact S3 object versions.
6. Verifies both SHA-256 checksums.
7. Extracts and validates the backend CDK assembly.
8. Deploys `ProductionStack`.
9. Uploads frontend files to the private production S3 bucket.
10. Creates a CloudFront invalidation.
11. Waits for invalidation completion.
12. Runs an HTTPS frontend smoke test.

Production promotion uses the same backend and frontend artifacts that passed staging rather than rebuilding the application.

## 7. IAM and Access Control

AWS IAM Identity Center is used for human access.

The implementation defines three workforce groups:

| Group | Responsibility |
|---|---|
| RemitOS-ReadOnly | Read-only AWS access |
| RemitOS-Releaser | GitHub release operations |
| RemitOS-Approver | Production deployment initiation |

The intended production approval model requires an authorized approver to authenticate through IAM Identity Center with MFA and initiate the production CodeBuild project.

The production deployment role is separate from the human approver's permissions.

The CodeBuild service role receives the permissions needed to retrieve release artifacts, deploy production infrastructure, publish frontend files, and invalidate CloudFront.

## 8. CDK Bootstrap

AWS CDK bootstrap resources are configured in both deployment regions.

| Region | Bootstrap Stack |
|---|---|
| us-east-2 | CDKToolkit |
| us-west-2 | CDKToolkit |

Bootstrap version: 32

The bootstrap infrastructure provides:

- CDK asset storage.
- Deployment roles.
- File publishing roles.
- CloudFormation execution role.
- Bootstrap version parameter.

The CloudFormation execution role currently has AdministratorAccess. Replacing this with a tested least-privilege policy remains a security improvement to complete.

## 9. Audit Logging

A multi-region AWS CloudTrail trail is configured.

| Configuration | Value |
|---|---|
| Trail | remitos-account-multiregion-trail |
| Logging bucket | remitos-cloudtrail-logs-970478134604 |
| Home region | us-east-2 |
| Event coverage | Management read/write events |
| Log file validation | Enabled |
| Encryption | SSE-S3 |
| Lifecycle retention | 30 days |

CloudTrail provides an audit trail for AWS management API activity, including deployment and IAM operations.

## 10. Security Design

The implementation includes the following security controls:

- Separate staging and production environments.
- Private S3 frontend buckets.
- S3 Block Public Access.
- CloudFront Origin Access Control.
- HTTPS-only S3 bucket policies.
- Versioned release artifact storage.
- SHA-256 artifact verification.
- Dedicated CodeBuild service roles.
- Restricted production CodeBuild initiation permissions.
- IAM Identity Center workforce groups.
- Multi-region CloudTrail management event logging.

## 11. Release Lifecycle

The complete release lifecycle is:

Developer Commit → GitHub Release Branch → GitHub Actions → CodeBuild Runner → Build and Test → Staging Deployment → Smoke Tests → Versioned S3 Artifacts → SSM PASS Record → Identity Center Approval → Production CodeBuild → Artifact Verification → Production Deployment → CloudFront Invalidation → Production Smoke Test

## 12. Operational Notes and Future Improvements

The following items should be addressed before using the implementation for real customer traffic:

- Replace the bootstrap CloudFormation execution role's AdministratorAccess with a tested least-privilege policy.
- Verify production promotions are initiated through the Identity Center Approver permission set.
- Complete frontend-to-GraphQL backend integration.
- Rotate any exposed GraphQL API keys and manage credentials securely.
- Add production CloudWatch alarms and operational monitoring.
- Document production rollback and recovery procedures.
- Test the complete release lifecycle, including failed deployment and recovery scenarios.

---

**Architecture objective:** Ensure that application changes are consistently built, tested, packaged, audited, and promoted from staging to production using controlled and reproducible release artifacts.