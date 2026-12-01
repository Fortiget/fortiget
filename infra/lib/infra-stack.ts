import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import { Construct } from 'constructs';

export class InfraStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      autoDeleteObjects: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const filesBucket = new s3.Bucket(this, 'FilesBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const fileCatalog = new dynamodb.Table(this, 'FileCatalog', {
      partitionKey: {
        name: 'fileId',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    fileCatalog.addGlobalSecondaryIndex({
      indexName: 'ByCategory',
      partitionKey: {
        name: 'category',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'fileId',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    const bedrockModelId = new cdk.CfnParameter(this, 'BedrockModelId', {
      type: 'String',
      default: 'amazon.nova-micro-v1:0',
      description: 'Bedrock foundation model ID available in the deployment region.',
      allowedPattern: '^[A-Za-z0-9._:-]+$',
    });

    const classifierFunction = new lambda.Function(this, 'FileClassifier', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
exports.handler = async () => {
  throw new Error('File classification handler is not implemented.');
};
`),
      timeout: cdk.Duration.seconds(30),
      environment: {
        FILES_BUCKET_NAME: filesBucket.bucketName,
        FILE_CATALOG_TABLE_NAME: fileCatalog.tableName,
        BEDROCK_MODEL_ID: bedrockModelId.valueAsString,
      },
    });

    const modelArn = cdk.Fn.join('', [
      'arn:',
      cdk.Aws.PARTITION,
      ':bedrock:',
      cdk.Aws.REGION,
      '::foundation-model/',
      bedrockModelId.valueAsString,
    ]);

    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [filesBucket.arnForObjects('*')],
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:PutItem'],
        resources: [fileCatalog.tableArn],
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [modelArn],
      }),
    );

    filesBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(classifierFunction),
    );

    const distribution = new cloudfront.Distribution(this, 'SiteDistribution', {
      defaultRootObject: 'index.html',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
    });

    new s3deploy.BucketDeployment(this, 'DeployClient', {
      sources: [
        s3deploy.Source.asset(path.join(__dirname, '../../fortiget-client/dist')),
      ],
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
    });

    const catalogFunction = new lambda.Function(this, 'CatalogApi', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
exports.handler = async () => ({
  statusCode: 501,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ error: 'not_implemented' }),
});
`),
      environment: {
        FILE_CATALOG_TABLE_NAME: fileCatalog.tableName,
        CATALOG_INDEX_NAME: 'ByCategory',
      },
    });

    catalogFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [`${fileCatalog.tableArn}/index/ByCategory`],
      }),
    );
    catalogFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Scan'],
        resources: [fileCatalog.tableArn],
      }),
    );

    const catalogApi = new apigwv2.HttpApi(this, 'CatalogHttpApi', {
      corsPreflight: {
        allowOrigins: [`https://${distribution.distributionDomainName}`],
        allowMethods: [apigwv2.CorsHttpMethod.GET],
        allowHeaders: ['content-type'],
      },
    });
    const catalogIntegration = new integrations.HttpLambdaIntegration(
      'CatalogIntegration',
      catalogFunction,
    );
    catalogApi.addRoutes({
      path: '/files',
      methods: [apigwv2.HttpMethod.GET],
      integration: catalogIntegration,
    });
    catalogApi.addRoutes({
      path: '/categories',
      methods: [apigwv2.HttpMethod.GET],
      integration: catalogIntegration,
    });

    new cdk.CfnOutput(this, 'WebsiteUrl', {
      value: `https://${distribution.distributionDomainName}`,
    });
    new cdk.CfnOutput(this, 'ApiUrl', {
      value: catalogApi.apiEndpoint,
    });
  }
}
