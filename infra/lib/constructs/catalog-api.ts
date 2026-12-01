import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';

export interface CatalogApiProps {
  fileCatalog: dynamodb.Table;
  websiteOrigin: string;
}

export class CatalogApi extends Construct {
  readonly api: apigwv2.HttpApi;

  constructor(scope: Construct, id: string, props: CatalogApiProps) {
    super(scope, id);

    const catalogFunction = new lambda.Function(this, 'Function', {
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
        FILE_CATALOG_TABLE_NAME: props.fileCatalog.tableName,
        CATALOG_INDEX_NAME: 'ByCategory',
      },
    });

    catalogFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [`${props.fileCatalog.tableArn}/index/ByCategory`],
      }),
    );
    catalogFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Scan'],
        resources: [props.fileCatalog.tableArn],
      }),
    );

    this.api = new apigwv2.HttpApi(this, 'HttpApi', {
      corsPreflight: {
        allowOrigins: [props.websiteOrigin],
        allowMethods: [apigwv2.CorsHttpMethod.GET],
        allowHeaders: ['content-type'],
      },
    });
    const catalogIntegration = new integrations.HttpLambdaIntegration(
      'Integration',
      catalogFunction,
    );
    this.api.addRoutes({
      path: '/files',
      methods: [apigwv2.HttpMethod.GET],
      integration: catalogIntegration,
    });
    this.api.addRoutes({
      path: '/categories',
      methods: [apigwv2.HttpMethod.GET],
      integration: catalogIntegration,
    });
  }
}
