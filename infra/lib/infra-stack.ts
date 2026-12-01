import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { CatalogApi } from './constructs/catalog-api';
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
    new FileClassifier(this, 'FileClassifier', {
      filesBucket: fileStorage.filesBucket,
      fileCatalog: fileStorage.fileCatalog,
      bedrockModelId: bedrockModelId.valueAsString,
    });

    const catalogApi = new CatalogApi(this, 'CatalogApi', {
      fileCatalog: fileStorage.fileCatalog,
      websiteOrigin: `https://${website.distribution.distributionDomainName}`,
    });

    new cdk.CfnOutput(this, 'WebsiteUrl', {
      value: `https://${website.distribution.distributionDomainName}`,
    });
    new cdk.CfnOutput(this, 'ApiUrl', {
      value: catalogApi.api.apiEndpoint,
    });
  }
}
