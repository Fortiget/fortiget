import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { join } from 'node:path';

export interface FileClassifierProps {
  filesBucket: s3.Bucket;
  tasksBucket: s3.Bucket;
  taskCatalog: dynamodb.Table;
  solutions: dynamodb.Table;
  bedrockModelId: string;
  classifierSchedule: string;
}

export class FileClassifier extends Construct {
  constructor(scope: Construct, id: string, props: FileClassifierProps) {
    super(scope, id);

    const classifierFunction = new nodejs.NodejsFunction(this, 'Function', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      entry: join(__dirname, '../../lambda/file-classifier/index.ts'),
      bundling: {
        externalModules: [
          '@aws-sdk/client-s3',
          '@aws-sdk/client-dynamodb',
          '@aws-sdk/lib-dynamodb',
          '@aws-sdk/client-bedrock-runtime',
        ],
      },
      timeout: cdk.Duration.seconds(30),
      environment: {
        FILES_BUCKET_NAME: props.filesBucket.bucketName,
        TASKS_BUCKET_NAME: props.tasksBucket.bucketName,
        TASK_CATALOG_TABLE_NAME: props.taskCatalog.tableName,
        SOLUTIONS_TABLE_NAME: props.solutions.tableName,
        BEDROCK_MODEL_ID: props.bedrockModelId,
      },
    });

    const modelArn = cdk.Fn.join('', [
      'arn:',
      cdk.Aws.PARTITION,
      ':bedrock:',
      cdk.Aws.REGION,
      '::foundation-model/',
      props.bedrockModelId,
    ]);

    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [props.tasksBucket.bucketArn],
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [props.tasksBucket.arnForObjects('*')],
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [props.filesBucket.bucketArn],
        conditions: {
          StringLike: {
            's3:prefix': ['candidates/', 'candidates/*'],
          },
        },
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [
          props.filesBucket.arnForObjects('candidates/*'),
          props.filesBucket.arnForObjects('baseline/default.yaml'),
        ],
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:DeleteObject'],
        resources: [props.filesBucket.arnForObjects('candidates/*')],
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Scan', 'dynamodb:PutItem', 'dynamodb:DeleteItem'],
        resources: [props.taskCatalog.tableArn],
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'dynamodb:Scan',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
        ],
        resources: [props.solutions.tableArn],
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [modelArn],
      }),
    );

    const schedule = getSchedule(props.classifierSchedule);
    if (schedule) {
      new events.Rule(this, 'Schedule', {
        schedule,
        targets: [new targets.LambdaFunction(classifierFunction)],
      });
    }
  }
}

function getSchedule(expression: string): events.Schedule | undefined {
  if (expression === 'never') {
    return undefined;
  }

  if (/^rate\(\d+\s+(minute|minutes|hour|hours|day|days)\)$/i.test(expression)) {
    return events.Schedule.expression(expression);
  }

  const cron = /^cron\(([^)]+)\)$/i.exec(expression);
  if (cron && cron[1].trim().split(/\s+/).length === 6) {
    return events.Schedule.expression(expression);
  }

  throw new Error(
    'classifierSchedule must be "never", a rate(...) expression, or a six-field cron(...) expression.',
  );
}
