import { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  GetCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';

const client = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(client);
const TABLE_NAME = process.env.TABLE_NAME!;

// Handles: GET /strategies, POST /strategies, GET/PUT/DELETE /strategies/{strategyId}
// Auth: Cognito authorizer injects the user's sub into requestContext.authorizer
export const handler = async (event: any): Promise<APIGatewayProxyResultV2> => {
  const userId = event.requestContext?.authorizer?.claims?.sub || 'anonymous'; // REST API + Cognito authorizer shape
  const method = event.httpMethod;
  const strategyId = event.pathParameters?.strategyId;

  try {
    if (method === 'GET' && !strategyId) {
      return await listStrategies(userId);
    }
    if (method === 'GET' && strategyId) {
      return await getStrategy(userId, strategyId);
    }
    if (method === 'POST') {
      return await createStrategy(userId, JSON.parse(event.body || '{}'));
    }
    if (method === 'PUT' && strategyId) {
      return await updateStrategy(userId, strategyId, JSON.parse(event.body || '{}'));
    }
    if (method === 'DELETE' && strategyId) {
      return await deleteStrategy(userId, strategyId);
    }

    return respond(400, { error: 'Unsupported method/route' });
  } catch (err: any) {
    console.error(err);
    return respond(500, { error: 'Internal server error', detail: err.message });
  }
};

async function listStrategies(userId: string): Promise<APIGatewayProxyResultV2> {
  const result = await ddb.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `USER#${userId}`,
        ':sk': 'STRATEGY#',
      },
    }),
  );
  return respond(200, { strategies: result.Items || [] });
}

async function getStrategy(userId: string, strategyId: string): Promise<APIGatewayProxyResultV2> {
  const result = await ddb.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: `USER#${userId}`, SK: `STRATEGY#${strategyId}` },
    }),
  );
  if (!result.Item) return respond(404, { error: 'Strategy not found' });
  return respond(200, result.Item);
}

// Expected body shape:
// { name: string, indicator: "supertrend" | "ema_adx_cross" | "supply_demand",
//   params: { atrPeriod?: number, multiplier?: number, emaFast?: number, emaSlow?: number, adxThreshold?: number },
//   symbol: string }
async function createStrategy(userId: string, body: any): Promise<APIGatewayProxyResultV2> {
  if (!body.name || !body.indicator || !body.symbol) {
    return respond(400, { error: 'name, indicator, and symbol are required' });
  }

  const strategyId = randomUUID();
  const item = {
    PK: `USER#${userId}`,
    SK: `STRATEGY#${strategyId}`,
    // GSI1 lets signal-engine find all active strategies watching a given symbol,
    // across all users, without scanning the whole table.
    GSI1PK: `SYMBOL#${body.symbol}`,
    GSI1SK: `STRATEGY#${strategyId}`,
    strategyId,
    userId,
    name: body.name,
    indicator: body.indicator,
    params: body.params || {},
    symbol: body.symbol,
    active: true,
    createdAt: new Date().toISOString(),
  };

  await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return respond(201, item);
}

async function updateStrategy(userId: string, strategyId: string, body: any): Promise<APIGatewayProxyResultV2> {
  const existing = await ddb.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: `USER#${userId}`, SK: `STRATEGY#${strategyId}` },
    }),
  );
  if (!existing.Item) return respond(404, { error: 'Strategy not found' });

  const updated = {
    ...existing.Item,
    ...body,
    strategyId, // never allow overwrite of id
    userId,
    updatedAt: new Date().toISOString(),
  };

  await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: updated }));
  return respond(200, updated);
}

async function deleteStrategy(userId: string, strategyId: string): Promise<APIGatewayProxyResultV2> {
  await ddb.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: { PK: `USER#${userId}`, SK: `STRATEGY#${strategyId}` },
    }),
  );
  return respond(204, {});
}

function respond(statusCode: number, body: any): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  } as any;
}
