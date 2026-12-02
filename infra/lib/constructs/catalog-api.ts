import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import { Construct } from 'constructs';
import { join } from 'node:path';

export interface CatalogApiProps {
  taskCatalog: dynamodb.Table;
  websiteOrigin: string;
}

export class CatalogApi extends Construct {
  readonly api: apigwv2.HttpApi;

  constructor(scope: Construct, id: string, props: CatalogApiProps) {
    super(scope, id);

    const catalogFunction = new nodejs.NodejsFunction(this, 'Function', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      entry: join(__dirname, '../../lambda/catalog-api/index.ts'),
      bundling: {
        externalModules: [
          '@aws-sdk/client-dynamodb',
          '@aws-sdk/lib-dynamodb',
        ],
      },
      environment: {
        TASK_CATALOG_TABLE_NAME: props.taskCatalog.tableName,
      },
    });

    catalogFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Scan'],
        resources: [props.taskCatalog.tableArn],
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
      path: '/tasks',
      methods: [apigwv2.HttpMethod.GET],
      integration: catalogIntegration,
    });
  }
}
