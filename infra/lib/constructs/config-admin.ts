import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface ConfigAdminProps {
  filesBucket: s3.Bucket;
}

export class ConfigAdmin extends Construct {
  readonly role: iam.Role;

  constructor(scope: Construct, id: string, props: ConfigAdminProps) {
    super(scope, id);

    this.role = new iam.Role(this, 'Role', {
      assumedBy: new iam.AccountPrincipal(cdk.Stack.of(this).account),
      description: 'Admin access to the private configuration bucket.',
    });
    this.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [props.filesBucket.bucketArn],
      }),
    );
    this.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [props.filesBucket.arnForObjects('*')],
      }),
    );
  }
}
