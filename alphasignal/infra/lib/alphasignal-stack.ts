import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs';
import * as lambdaBase from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as path from 'path';

interface AlphaSignalStackProps extends cdk.StackProps {
  domainName?: string;
}

export class AlphaSignalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: AlphaSignalStackProps) {
    super(scope, id, props);

    // ============================================================
    // BUDGET SAFETY NET — deploy this first, mentally, even though
    // CDK deploys everything together. Set your real email below.
    // ============================================================
    const alertEmail = this.node.tryGetContext('alertEmail') || 'you@example.com';

    [10, 25, 50].forEach((amount) => {
      new budgets.CfnBudget(this, `Budget${amount}`, {
        budget: {
          budgetType: 'COST',
          timeUnit: 'MONTHLY',
          budgetLimit: { amount, unit: 'USD' },
        },
        notificationsWithSubscribers: [
          {
            notification: {
              notificationType: 'ACTUAL',
              comparisonOperator: 'GREATER_THAN',
              threshold: 80,
            },
            subscribers: [{ subscriptionType: 'EMAIL', address: alertEmail }],
          },
        ],
      });
    });

    // ============================================================
    // PHASE 1: AUTH — Cognito
    // ============================================================
    const userPool = new cognito.UserPool(this, 'AlphaSignalUserPool', {
      userPoolName: 'AlphaSignalUsers',
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY, // change to RETAIN before real production use
    });

    const userPoolClient = new cognito.UserPoolClient(this, 'AlphaSignalUserPoolClient', {
      userPool,
      authFlows: { userPassword: true, userSrp: true },
      generateSecret: false, // false because a browser SPA / Next.js frontend will use this directly
    });

    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(this, 'AlphaSignalAuthorizer', {
      cognitoUserPools: [userPool],
    });

    // ============================================================
    // PHASE 1: DATA — DynamoDB single-table design
    // PK/SK pattern:
    //   USER#<userId>            / PROFILE                -> user profile
    //   USER#<userId>            / STRATEGY#<strategyId>  -> saved strategy
    //   USER#<userId>            / WATCHLIST#<symbol>     -> watchlist item
    //   SYMBOL#<symbol>          / SIGNAL#<timestamp>     -> generated signal
    //   BACKTEST#<backtestId>    / RESULT                 -> backtest result
    // GSI1 lets you query all signals for a symbol regardless of user
    // ============================================================
    const table = new dynamodb.TableV2(this, 'AlphaSignalTable', {
      tableName: 'AlphaSignalTable',
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(), // pay-per-request, safest for unpredictable portfolio-project traffic
      removalPolicy: cdk.RemovalPolicy.DESTROY, // change to RETAIN before real production use
      globalSecondaryIndexes: [
        {
          indexName: 'GSI1',
          partitionKey: { name: 'GSI1PK', type: dynamodb.AttributeType.STRING },
          sortKey: { name: 'GSI1SK', type: dynamodb.AttributeType.STRING },
        },
      ],
    });

    // ============================================================
    // PHASE 2: STORAGE — S3 for historical OHLCV data + frontend hosting
    // ============================================================
    const historicalDataBucket = new s3.Bucket(this, 'HistoricalDataBucket', {
      bucketName: `alphasignal-historical-data-${this.account}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [
        {
          // keep storage inside free tier by expiring very old raw pulls after 180 days
          expiration: cdk.Duration.days(180),
        },
      ],
    });

    const frontendBucket = new s3.Bucket(this, 'FrontendBucket', {
      bucketName: `alphasignal-frontend-${this.account}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });

    const distribution = new cloudfront.Distribution(this, 'FrontendDistribution', {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(frontendBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
      defaultRootObject: 'index.html',
      errorResponses: [
        { httpStatus: 404, responseHttpStatus: 200, responsePagePath: '/index.html' },
      ],
    });

    // ============================================================
    // MESSAGING — SQS (ingest -> signal engine) + SNS (alerts)
    // ============================================================
    const signalQueue = new sqs.Queue(this, 'SignalProcessingQueue', {
      queueName: 'AlphaSignal-SignalProcessingQueue',
      visibilityTimeout: cdk.Duration.seconds(60),
      deadLetterQueue: {
        queue: new sqs.Queue(this, 'SignalProcessingDLQ', {
          queueName: 'AlphaSignal-SignalProcessingDLQ',
        }),
        maxReceiveCount: 3,
      },
    });

    const alertsTopic = new sns.Topic(this, 'AlertsTopic', {
      topicName: 'AlphaSignal-Alerts',
    });
    alertsTopic.addSubscription(new subscriptions.EmailSubscription(alertEmail));

    // ============================================================
    // PHASE 1: LAMBDA — strategies CRUD
    // ============================================================
    const strategiesCrudFn = new lambda.NodejsFunction(this, 'StrategiesCrudFn', {
      functionName: 'AlphaSignal-StrategiesCrud',
      entry: path.join(__dirname, '../../lambda/strategies-crud/index.ts'),
      handler: 'handler',
      runtime: lambdaBase.Runtime.NODEJS_20_X,
      memorySize: 256,
      timeout: cdk.Duration.seconds(10),
      environment: {
        TABLE_NAME: table.tableName,
      },
    });
    table.grantReadWriteData(strategiesCrudFn);

    // ============================================================
    // PHASE 2: LAMBDA — market data ingestion (scheduled)
    // ============================================================
    const marketDataIngestFn = new lambda.NodejsFunction(this, 'MarketDataIngestFn', {
      functionName: 'AlphaSignal-MarketDataIngest',
      entry: path.join(__dirname, '../../lambda/market-data-ingest/index.ts'),
      handler: 'handler',
      runtime: lambdaBase.Runtime.NODEJS_20_X,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      environment: {
        HISTORICAL_DATA_BUCKET: historicalDataBucket.bucketName,
        SIGNAL_QUEUE_URL: signalQueue.queueUrl,
        SECRET_NAME: 'alphasignal/market-data-api-key',
      },
    });
    historicalDataBucket.grantReadWrite(marketDataIngestFn);
    signalQueue.grantSendMessages(marketDataIngestFn);
    marketDataIngestFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:alphasignal/market-data-api-key*`],
      }),
    );

    // EventBridge Scheduler — runs every 5 minutes. Adjust rate to control
    // free-tier usage; 5min = ~8,640 invocations/month, well within free tier.
    const schedulerRole = new iam.Role(this, 'SchedulerRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'),
    });
    marketDataIngestFn.grantInvoke(schedulerRole);

    new scheduler.CfnSchedule(this, 'MarketDataSchedule', {
      name: 'AlphaSignal-MarketDataSchedule',
      scheduleExpression: 'rate(5 minutes)',
      flexibleTimeWindow: { mode: 'OFF' },
      target: {
        arn: marketDataIngestFn.functionArn,
        roleArn: schedulerRole.roleArn,
        input: JSON.stringify({ symbol: 'XAUUSD', interval: '5min' }),
      },
    });

    // ============================================================
    // PHASE 3: LAMBDA — signal engine (triggered by SQS)
    // ============================================================
    const signalEngineFn = new lambda.NodejsFunction(this, 'SignalEngineFn', {
      functionName: 'AlphaSignal-SignalEngine',
      entry: path.join(__dirname, '../../lambda/signal-engine/index.ts'),
      handler: 'handler',
      runtime: lambdaBase.Runtime.NODEJS_20_X,
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      environment: {
        TABLE_NAME: table.tableName,
        ALERTS_TOPIC_ARN: alertsTopic.topicArn,
      },
    });
    table.grantReadWriteData(signalEngineFn);
    alertsTopic.grantPublish(signalEngineFn);
    signalEngineFn.addEventSource(new SqsEventSource(signalQueue, { batchSize: 5 }));

    // ============================================================
    // PHASE 4: BACKTESTING — Step Functions + Lambda
    // ============================================================
    const backtestFn = new lambda.NodejsFunction(this, 'BacktestFn', {
      functionName: 'AlphaSignal-Backtest',
      entry: path.join(__dirname, '../../lambda/backtest/index.ts'),
      handler: 'handler',
      runtime: lambdaBase.Runtime.NODEJS_20_X,
      memorySize: 512,
      timeout: cdk.Duration.minutes(10),
      environment: {
        TABLE_NAME: table.tableName,
        HISTORICAL_DATA_BUCKET: historicalDataBucket.bucketName,
      },
    });
    table.grantReadWriteData(backtestFn);
    historicalDataBucket.grantRead(backtestFn);

    const runBacktestTask = new tasks.LambdaInvoke(this, 'RunBacktestTask', {
      lambdaFunction: backtestFn,
      outputPath: '$.Payload',
    });

    const backtestStateMachine = new sfn.StateMachine(this, 'BacktestStateMachine', {
      stateMachineName: 'AlphaSignal-BacktestOrchestrator',
      definitionBody: sfn.DefinitionBody.fromChainable(runBacktestTask),
      timeout: cdk.Duration.minutes(15),
    });

    // ============================================================
    // API GATEWAY — wires strategies CRUD + backtest trigger
    // ============================================================
    const api = new apigateway.RestApi(this, 'AlphaSignalApi', {
      restApiName: 'AlphaSignal API',
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: apigateway.Cors.ALL_METHODS,
        allowHeaders: ['Content-Type', 'Authorization'],
      },
      deployOptions: { stageName: 'prod' },
    });

    const strategiesResource = api.root.addResource('strategies');
    strategiesResource.addMethod('GET', new apigateway.LambdaIntegration(strategiesCrudFn), {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    });
    strategiesResource.addMethod('POST', new apigateway.LambdaIntegration(strategiesCrudFn), {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    });

    const strategyItemResource = strategiesResource.addResource('{strategyId}');
    strategyItemResource.addMethod('GET', new apigateway.LambdaIntegration(strategiesCrudFn), {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    });
    strategyItemResource.addMethod('PUT', new apigateway.LambdaIntegration(strategiesCrudFn), {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    });
    strategyItemResource.addMethod('DELETE', new apigateway.LambdaIntegration(strategiesCrudFn), {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    });

    const backtestResource = api.root.addResource('backtest');
    const backtestTriggerFn = new lambda.NodejsFunction(this, 'BacktestTriggerFn', {
      functionName: 'AlphaSignal-BacktestTrigger',
      entry: path.join(__dirname, '../../lambda/backtest/trigger.ts'),
      handler: 'handler',
      runtime: lambdaBase.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(10),
      environment: {
        STATE_MACHINE_ARN: backtestStateMachine.stateMachineArn,
      },
    });
    backtestStateMachine.grantStartExecution(backtestTriggerFn);
    backtestResource.addMethod('POST', new apigateway.LambdaIntegration(backtestTriggerFn), {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    });

    // ============================================================
    // OUTPUTS
    // ============================================================
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'ApiUrl', { value: api.url });
    new cdk.CfnOutput(this, 'CloudFrontUrl', { value: distribution.distributionDomainName });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'HistoricalDataBucketName', { value: historicalDataBucket.bucketName });
    new cdk.CfnOutput(this, 'AlertsTopicArn', { value: alertsTopic.topicArn });
    new cdk.CfnOutput(this, 'BacktestStateMachineArn', { value: backtestStateMachine.stateMachineArn });
  }
}
