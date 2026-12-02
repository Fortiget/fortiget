import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { InfraStack } from '../lib/infra-stack';

describe('InfraStack', () => {
  const app = new cdk.App();
  const stack = new InfraStack(app, 'TestStack');
  const template = Template.fromStack(stack);

  test('groups infrastructure under focused top-level constructs', () => {
    expect(stack.node.tryFindChild('Website')).toBeDefined();
    expect(stack.node.tryFindChild('FileStorage')).toBeDefined();
    expect(
      stack.node.tryFindChild('FileClassifier')?.node.tryFindChild('Function'),
    ).toBeDefined();
    expect(
      stack.node.tryFindChild('CatalogApi')?.node.tryFindChild('Function'),
    ).toBeDefined();
  });

  test('stores configuration files in a private encrypted bucket retained on destroy', () => {
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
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
      },
    });
  });

  test('indexes catalog files by category with on-demand billing and retains metadata', () => {
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [{ AttributeName: 'fileId', KeyType: 'HASH' }],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'ByCategory',
            KeySchema: [
              { AttributeName: 'category', KeyType: 'HASH' },
              { AttributeName: 'fileId', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
      },
    });
  });

  test('triggers a classifier on file uploads with narrowly scoped permissions', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Handler: 'index.handler',
      Environment: {
        Variables: Match.objectLike({
          FILES_BUCKET_NAME: Match.anyValue(),
          FILE_CATALOG_TABLE_NAME: Match.anyValue(),
          BEDROCK_MODEL_ID: Match.anyValue(),
        }),
      },
    });
    expect(template.toJSON().Parameters.BedrockModelId.Default).toBe(
      'amazon.nova-micro-v1:0',
    );
    template.hasResourceProperties('Custom::S3BucketNotifications', {
      NotificationConfiguration: {
        LambdaFunctionConfigurations: Match.arrayWith([
          Match.objectLike({
            Events: ['s3:ObjectCreated:*'],
            LambdaFunctionArn: Match.anyValue(),
          }),
        ]),
      },
    });
    template.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunction',
      Principal: 's3.amazonaws.com',
      SourceArn: Match.anyValue(),
    });

    const policies = template.findResources(
      'AWS::IAM::Policy',
    ) as Record<
      string,
      {
        Properties: {
          PolicyDocument: {
            Statement: Array<{ Action: string | string[]; Resource: unknown }>;
          };
        };
      }
    >;
    const policyStatements = Object.values(policies).flatMap(
      (resource) => resource.Properties.PolicyDocument.Statement,
    );
    const modelPermission = policyStatements.find(
      ({ Action }) => Action === 'bedrock:InvokeModel',
    );
    const fileReadPermission = policyStatements.find(
      ({ Action }) => Action === 's3:GetObject',
    );
    const catalogWritePermission = policyStatements.find(
      ({ Action }) => Action === 'dynamodb:PutItem',
    );

    expect(modelPermission).toBeDefined();
    expect(modelPermission?.Resource).not.toBe('*');
    expect(JSON.stringify(modelPermission?.Resource)).toContain('foundation-model');
    expect(fileReadPermission).toBeDefined();
    expect(fileReadPermission?.Resource).not.toBe('*');
    expect(JSON.stringify(fileReadPermission?.Resource)).toContain('FilesBucket');
    expect(catalogWritePermission).toBeDefined();
    expect(catalogWritePermission?.Resource).not.toBe('*');
    expect(JSON.stringify(catalogWritePermission?.Resource)).toContain(
      'FileCatalog',
    );
  });

  test('packages Lambda handlers from asset files instead of inline source', () => {
    const functions = Object.values(
      template.findResources('AWS::Lambda::Function'),
    ).filter(
      (resource) => resource.Properties.Runtime === 'nodejs22.x',
    ) as Array<{
      Properties: {
        Code: {
          S3Bucket?: unknown;
          S3Key?: unknown;
          ZipFile?: unknown;
        };
        Runtime: string;
      };
    }>;

    expect(functions).toHaveLength(2);
    for (const { Properties: { Code } } of functions) {
      expect(Code.S3Bucket).toBeDefined();
      expect(Code.S3Key).toBeDefined();
      expect(Code.ZipFile).toBeUndefined();
    }
  });

  test('serves a GET-only catalog API with CORS restricted to the website', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      ProtocolType: 'HTTP',
      CorsConfiguration: Match.objectLike({
        AllowMethods: ['GET'],
        AllowOrigins: Match.anyValue(),
      }),
    });
    const apiResources = template.findResources(
      'AWS::ApiGatewayV2::Api',
    ) as Record<
      string,
      { Properties: { CorsConfiguration: { AllowOrigins: unknown[] } } }
    >;
    const allowedOrigins =
      Object.values(apiResources)[0].Properties.CorsConfiguration.AllowOrigins;
    expect(allowedOrigins).toHaveLength(1);
    expect(JSON.stringify(allowedOrigins[0])).toContain('SiteDistribution');
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'GET /files',
      AuthorizationType: 'NONE',
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'GET /categories',
      AuthorizationType: 'NONE',
    });
    template.hasOutput('ApiUrl', { Value: Match.anyValue() });
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        PriceClass: 'PriceClass_100',
      }),
    });
  });

  test('limits catalog Lambda access to metadata queries', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Environment: {
        Variables: Match.objectLike({
          CATALOG_INDEX_NAME: 'ByCategory',
          FILE_CATALOG_TABLE_NAME: Match.anyValue(),
        }),
      },
    });

    const functions = template.findResources(
      'AWS::Lambda::Function',
    ) as Record<
      string,
      {
        Properties: {
          Environment?: { Variables?: Record<string, unknown> };
          Role: { 'Fn::GetAtt'?: [string, string] };
        };
      }
    >;
    const catalogFunction = Object.values(functions).find(
      ({ Properties }) =>
        Properties.Environment?.Variables?.CATALOG_INDEX_NAME === 'ByCategory',
    );
    const catalogRoleId = catalogFunction?.Properties.Role['Fn::GetAtt']?.[0];
    expect(catalogRoleId).toBeDefined();

    const policies = template.findResources(
      'AWS::IAM::Policy',
    ) as Record<
      string,
      {
        Properties: {
          Roles: Array<{ Ref?: string }>;
          PolicyDocument: {
            Statement: Array<{ Action: string | string[]; Resource: unknown }>;
          };
        };
      }
    >;
    const catalogStatements = Object.values(policies)
      .filter(({ Properties }) =>
        Properties.Roles.some((role) => role.Ref === catalogRoleId),
      )
      .flatMap(
        ({ Properties }) => Properties.PolicyDocument.Statement,
      );
    const hasAction = (action: string) =>
      catalogStatements.some(({ Action }) =>
        Array.isArray(Action) ? Action.includes(action) : Action === action,
      );

    const queryStatement = catalogStatements.find(
      ({ Action }) => Action === 'dynamodb:Query',
    );
    const scanStatement = catalogStatements.find(
      ({ Action }) => Action === 'dynamodb:Scan',
    );
    expect(hasAction('dynamodb:Query')).toBe(true);
    expect(hasAction('dynamodb:Scan')).toBe(true);
    expect(hasAction('s3:GetObject')).toBe(false);
    expect(hasAction('bedrock:InvokeModel')).toBe(false);
    expect(JSON.stringify(queryStatement?.Resource)).toContain(
      'FileCatalog',
    );
    expect(JSON.stringify(queryStatement?.Resource)).toContain(
      'index/ByCategory',
    );
    expect(JSON.stringify(scanStatement?.Resource)).toContain('FileCatalog');
  });

  test('hosts the built client privately behind CloudFront', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    template.hasResourceProperties('AWS::S3::Bucket', {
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
    template.resourceCountIs('AWS::CloudFront::Distribution', 1);
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: 'index.html',
        DefaultCacheBehavior: Match.objectLike({
          ViewerProtocolPolicy: 'redirect-to-https',
        }),
        Origins: Match.arrayWith([
          Match.objectLike({
            OriginAccessControlId: Match.anyValue(),
          }),
        ]),
      }),
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 's3:*',
            Condition: {
              Bool: {
                'aws:SecureTransport': 'false',
              },
            },
            Effect: 'Deny',
          }),
        ]),
      }),
    });
    template.resourceCountIs('Custom::CDKBucketDeployment', 1);
  });

  test('invalidates CloudFront when publishing and exports the site URL', () => {
    template.hasResourceProperties('Custom::CDKBucketDeployment', {
      DistributionPaths: ['/*'],
      Prune: true,
      WaitForDistributionInvalidation: true,
    });
    template.hasOutput('WebsiteUrl', {
      Value: Match.anyValue(),
    });
    const websiteUrl = template.toJSON().Outputs.WebsiteUrl.Value;
    expect(websiteUrl['Fn::Join'][1][0]).toBe('https://');
  });

  test('uses the catalog table without adding relational or global databases', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 1);
    template.resourceCountIs('AWS::DynamoDB::GlobalTable', 0);
    template.resourceCountIs('AWS::RDS::DBInstance', 0);
    template.resourceCountIs('AWS::RDS::DBCluster', 0);
  });
});
