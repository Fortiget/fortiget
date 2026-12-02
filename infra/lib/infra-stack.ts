import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { Construct } from 'constructs';
import { CatalogApi } from './constructs/catalog-api';
import { ConfigAdmin } from './constructs/config-admin';
import { FileClassifier } from './constructs/file-classifier';
import { FileStorage } from './constructs/file-storage';
import { Website } from './constructs/website';

export class InfraStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bedrockModelId = new cdk.CfnParameter(this, 'BedrockModelId', {
      type: 'String',
      default: 'amazon.nova-micro-v1:0',
      description: 'Bedrock foundation model ID available in the deployment region.',
      allowedPattern: '^[A-Za-z0-9._:-]+$',
    });

    const website = new Website(this, 'Website');
    const fileStorage = new FileStorage(this, 'FileStorage');
    const classifierSchedule =
      this.node.tryGetContext('classifierSchedule') ?? 'never';

    new FileClassifier(this, 'FileClassifier', {
      filesBucket: fileStorage.filesBucket,
      tasksBucket: fileStorage.tasksBucket,
      taskCatalog: fileStorage.taskCatalog,
      solutions: fileStorage.solutions,
      bedrockModelId: bedrockModelId.valueAsString,
      classifierSchedule,
    });

    const catalogApi = new CatalogApi(this, 'CatalogApi', {
      taskCatalog: fileStorage.taskCatalog,
    });

    website.distribution.addBehavior(
      '/api/*',
      new origins.HttpOrigin(
        `${catalogApi.api.apiId}.execute-api.${cdk.Aws.REGION}.amazonaws.com`,
      ),
      {
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        viewerProtocolPolicy:
          cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
    );

    const configAdmin = new ConfigAdmin(this, 'ConfigAdmin', {
      filesBucket: fileStorage.filesBucket,
    });

    new cdk.CfnOutput(this, 'WebsiteUrl', {
      value: `https://${website.distribution.distributionDomainName}`,
    });
    new cdk.CfnOutput(this, 'ApiUrl', {
      value: catalogApi.api.apiEndpoint,
    });
    new cdk.CfnOutput(this, 'ConfigAdminRoleArn', {
      value: configAdmin.role.roleArn,
    });
  }
}
