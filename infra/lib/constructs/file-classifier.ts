import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import { Construct } from 'constructs';

export interface FileClassifierProps {
  filesBucket: s3.Bucket;
  fileCatalog: dynamodb.Table;
  bedrockModelId: string;
}

export class FileClassifier extends Construct {
  constructor(scope: Construct, id: string, props: FileClassifierProps) {
    super(scope, id);

    const classifierFunction = new lambda.Function(this, 'Function', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
exports.handler = async () => {
  throw new Error('File classification handler is not implemented.');
};
`),
      timeout: cdk.Duration.seconds(30),
      environment: {
        FILES_BUCKET_NAME: props.filesBucket.bucketName,
        FILE_CATALOG_TABLE_NAME: props.fileCatalog.tableName,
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
        actions: ['s3:GetObject'],
        resources: [props.filesBucket.arnForObjects('*')],
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:PutItem'],
        resources: [props.fileCatalog.tableArn],
      }),
    );
    classifierFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [modelArn],
      }),
    );

    props.filesBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(classifierFunction),
    );
  }
}
