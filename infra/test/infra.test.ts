import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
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

  test('limits config-admin role to FilesBucket with account-level trust', () => {
    const roles = template.findResources('AWS::IAM::Role') as Record<
      string,
      {
        Properties: {
          AssumeRolePolicyDocument: unknown;
          Policies?: Array<{
            PolicyDocument: {
              Statement: Array<{
                Action: string | string[];
                Resource: unknown;
              }>;
            };
          }>;
        };
      }
    >;
    const adminRole = Object.entries(roles).find(([, role]) =>
      JSON.stringify(role.Properties.AssumeRolePolicyDocument).includes(
        'AWS::AccountId',
      ),
    );
    expect(adminRole).toBeDefined();

    const adminRoleId = adminRole?.[0];
    const adminPolicies = template.findResources(
      'AWS::IAM::Policy',
    ) as Record<
      string,
      {
        Properties: {
          Roles: Array<{ Ref?: string }>;
          PolicyDocument: {
            Statement: Array<{
              Action: string | string[];
              Resource: unknown;
            }>;
          };
        };
      }
    >;
    const adminStatements = Object.values(adminPolicies)
      .filter(({ Properties }) =>
        Properties.Roles.some((role) => role.Ref === adminRoleId),
      )
      .flatMap(({ Properties }) => Properties.PolicyDocument.Statement);
    expect(JSON.stringify(adminStatements)).toContain(
      'FileStorageFilesBucket',
    );
    expect(JSON.stringify(adminStatements)).not.toContain(
      'FileStorageTasksBucket',
    );
    expect(JSON.stringify(adminStatements)).not.toContain('"Resource":"*"');
    expect(template.toJSON().Outputs.ConfigAdminRoleArn).toBeDefined();
  });

  test('stores configs and tasks in separate private encrypted retained buckets', () => {
    const retainedBuckets = Object.values(
      template.findResources('AWS::S3::Bucket'),
    ).filter((resource) => resource.DeletionPolicy === 'Retain');
    expect(retainedBuckets).toHaveLength(2);
    for (const bucket of retainedBuckets) {
      expect(bucket.UpdateReplacePolicy).toBe('Retain');
      expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
      expect(bucket.Properties.BucketEncryption).toEqual({
        ServerSideEncryptionConfiguration: [
          {
            ServerSideEncryptionByDefault: {
              SSEAlgorithm: 'AES256',
            },
          },
        ],
      });
    }
  });

  test('creates task and solution tables with on-demand billing and retention', () => {
    const tables = Object.values(template.findResources('AWS::DynamoDB::Table'));
    expect(tables).toHaveLength(2);
    for (const table of tables) {
      expect(table.DeletionPolicy).toBe('Retain');
      expect(table.UpdateReplacePolicy).toBe('Retain');
      expect(table.Properties.BillingMode).toBe('PAY_PER_REQUEST');
      expect(table.Properties.KeySchema).toEqual([
        { AttributeName: 'taskId', KeyType: 'HASH' },
      ]);
    }
  });

  test('runs the classifier only from its optional schedule with scoped permissions', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Handler: 'index.handler',
      Environment: {
        Variables: Match.objectLike({
          FILES_BUCKET_NAME: Match.anyValue(),
          TASKS_BUCKET_NAME: Match.anyValue(),
          TASK_CATALOG_TABLE_NAME: Match.anyValue(),
          SOLUTIONS_TABLE_NAME: Match.anyValue(),
          BEDROCK_MODEL_ID: Match.anyValue(),
        }),
      },
    });
    expect(template.toJSON().Parameters.BedrockModelId.Default).toBe(
      'amazon.nova-micro-v1:0',
    );
    template.resourceCountIs('Custom::S3BucketNotifications', 0);
    template.resourceCountIs('AWS::Events::Rule', 0);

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
    const classifierFunction = Object.values(functions).find(
      ({ Properties }) =>
        Properties.Environment?.Variables?.FILES_BUCKET_NAME !== undefined,
    );
    const classifierRoleId =
      classifierFunction?.Properties.Role['Fn::GetAtt']?.[0];
    expect(classifierRoleId).toBeDefined();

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
    const policyStatements = Object.values(policies)
      .filter(({ Properties }) =>
        Properties.Roles.some((role) => role.Ref === classifierRoleId),
      )
      .flatMap(({ Properties }) => Properties.PolicyDocument.Statement);
    const modelPermission = policyStatements.find(
      ({ Action }) => Action === 'bedrock:InvokeModel',
    );
    const fileReadPermission = policyStatements.find(
      ({ Action, Resource }) =>
        Action === 's3:GetObject' &&
        JSON.stringify(Resource).includes('FileStorageFilesBucket'),
    );
    expect(modelPermission).toBeDefined();
    expect(modelPermission?.Resource).not.toBe('*');
    expect(JSON.stringify(modelPermission?.Resource)).toContain('foundation-model');
    expect(fileReadPermission).toBeDefined();
    expect(fileReadPermission?.Resource).not.toBe('*');
    expect(JSON.stringify(fileReadPermission?.Resource)).toContain('FilesBucket');
    const hasAction = (action: string) =>
      policyStatements.some(({ Action }) =>
        Array.isArray(Action) ? Action.includes(action) : Action === action,
      );
    expect(hasAction('dynamodb:PutItem')).toBe(true);
    expect(hasAction('dynamodb:GetItem')).toBe(false);
  });

  test('creates an EventBridge rule when a classifier rate is configured', () => {
    const scheduledApp = new cdk.App({
      context: { classifierSchedule: 'rate(1 day)' },
    });
    const scheduledStack = new InfraStack(scheduledApp, 'ScheduledStack');
    Template.fromStack(scheduledStack).hasResourceProperties(
      'AWS::Events::Rule',
      {
        ScheduleExpression: 'rate(1 day)',
      },
    );
  });

  test('creates an EventBridge rule when a six-field cron is configured', () => {
    const scheduledApp = new cdk.App({
      context: { classifierSchedule: 'cron(0 8 ? * MON-FRI *)' },
    });
    const scheduledStack = new InfraStack(scheduledApp, 'CronScheduledStack');
    Template.fromStack(scheduledStack).hasResourceProperties(
      'AWS::Events::Rule',
      {
        ScheduleExpression: 'cron(0 8 ? * MON-FRI *)',
      },
    );
  });

  test('rejects an invalid classifier schedule expression', () => {
    const invalidApp = new cdk.App({
      context: { classifierSchedule: 'every hour' },
    });

    expect(() => new InfraStack(invalidApp, 'InvalidScheduleStack')).toThrow(
      'classifierSchedule must be',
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

  test('serves only GET /api/tasks without a CORS dependency', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      ProtocolType: 'HTTP',
    });
    const apiResources = template.findResources(
      'AWS::ApiGatewayV2::Api',
    ) as Record<
      string,
      { Properties: { CorsConfiguration?: unknown } }
    >;
    expect(
      Object.values(apiResources)[0].Properties.CorsConfiguration,
    ).toBeUndefined();
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'GET /api/tasks',
      AuthorizationType: 'NONE',
    });
    template.resourceCountIs('AWS::ApiGatewayV2::Route', 1);
    template.hasOutput('ApiUrl', { Value: Match.anyValue() });
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        PriceClass: 'PriceClass_100',
      }),
    });
  });

  test('routes /api/* to the uncached HTTPS API origin and retains the S3 default', () => {
    const distributions = template.findResources(
      'AWS::CloudFront::Distribution',
    ) as Record<
      string,
      {
        Properties: {
          DistributionConfig: {
            CacheBehaviors?: Array<{
              AllowedMethods: string[];
              CachePolicyId: string;
              PathPattern: string;
              TargetOriginId: string;
            }>;
            DefaultCacheBehavior: { TargetOriginId: string };
            Origins: Array<{
              CustomOriginConfig?: { OriginProtocolPolicy: string };
              DomainName: unknown;
              Id: string;
              OriginAccessControlId?: unknown;
            }>;
          };
        };
      }
    >;
    const distribution = Object.values(distributions)[0];
    const config = distribution.Properties.DistributionConfig;
    const apiBehavior = config.CacheBehaviors?.find(
      ({ PathPattern }) => PathPattern === '/api/*',
    );

    expect(apiBehavior).toBeDefined();
    expect(apiBehavior?.AllowedMethods).toEqual(['GET', 'HEAD']);
    expect(apiBehavior?.CachePolicyId).toBe(
      cloudfront.CachePolicy.CACHING_DISABLED.cachePolicyId,
    );

    const apiOrigin = config.Origins.find(
      ({ Id }) => Id === apiBehavior?.TargetOriginId,
    );
    expect(JSON.stringify(apiOrigin?.DomainName)).toContain('execute-api');
    expect(apiOrigin?.CustomOriginConfig?.OriginProtocolPolicy).toBe(
      'https-only',
    );

    const defaultOrigin = config.Origins.find(
      ({ Id }) => Id === config.DefaultCacheBehavior.TargetOriginId,
    );
    expect(defaultOrigin?.OriginAccessControlId).toBeDefined();
  });

  test('limits task API Lambda access to task metadata only', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Environment: {
        Variables: Match.objectLike({
          TASK_CATALOG_TABLE_NAME: Match.anyValue(),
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
        Properties.Environment?.Variables?.TASK_CATALOG_TABLE_NAME !== undefined &&
        Properties.Environment?.Variables?.FILES_BUCKET_NAME === undefined,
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
    const catalogActions = catalogStatements.flatMap(({ Action }) =>
      Array.isArray(Action) ? Action : [Action],
    );
    expect(catalogActions).toEqual(['dynamodb:Scan']);
    const hasAction = (action: string) =>
      catalogStatements.some(({ Action }) =>
        Array.isArray(Action) ? Action.includes(action) : Action === action,
      );

    const scanStatement = catalogStatements.find(({ Action }) => Action === 'dynamodb:Scan');
    expect(hasAction('dynamodb:Query')).toBe(false);
    expect(hasAction('dynamodb:Scan')).toBe(true);
    expect(hasAction('s3:GetObject')).toBe(false);
    expect(hasAction('bedrock:InvokeModel')).toBe(false);
    expect(JSON.stringify(catalogStatements)).not.toContain('Solutions');
    expect(JSON.stringify(scanStatement?.Resource)).toContain('TaskCatalog');
    expect(template.toJSON().Outputs.ConfigAdminRoleArn).toBeDefined();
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

  test('uses only task and solution tables without adding relational or global databases', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 2);
    template.resourceCountIs('AWS::DynamoDB::GlobalTable', 0);
    template.resourceCountIs('AWS::RDS::DBInstance', 0);
    template.resourceCountIs('AWS::RDS::DBCluster', 0);
  });
});
