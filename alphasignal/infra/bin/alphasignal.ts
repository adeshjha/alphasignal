#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { AlphaSignalStack } from '../lib/alphasignal-stack';

const app = new cdk.App();

new AlphaSignalStack(app, 'AlphaSignalStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || 'ap-south-1',
  },
  domainName: app.node.tryGetContext('domainName'), // optional, pass with --context domainName=yourdomain.com
});
