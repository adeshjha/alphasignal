import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';

const s3 = new S3Client({});
const sqs = new SQSClient({});
const secretsManager = new SecretsManagerClient({});

const BUCKET = process.env.HISTORICAL_DATA_BUCKET!;
const QUEUE_URL = process.env.SIGNAL_QUEUE_URL!;
const SECRET_NAME = process.env.SECRET_NAME!;

interface Candle {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

// Triggered on a schedule by EventBridge Scheduler with { symbol, interval }
export const handler = async (event: { symbol: string; interval: string }) => {
  const { symbol, interval } = event;

  const apiKey = await getApiKey();
  const candles = await fetchLatestCandles(symbol, interval, apiKey);

  if (candles.length === 0) {
    console.log(`No new candles for ${symbol}`);
    return { status: 'no_data' };
  }

  // Store raw data in S3, partitioned by symbol/date for cheap querying later
  const date = new Date().toISOString().split('T')[0];
  const key = `${symbol}/${date}/${Date.now()}.json`;
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: JSON.stringify(candles),
      ContentType: 'application/json',
    }),
  );

  // Push latest candle to SQS -> triggers signal-engine Lambda
  const latestCandle = candles[candles.length - 1];
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: QUEUE_URL,
      MessageBody: JSON.stringify({ symbol, interval, candle: latestCandle, allCandles: candles }),
    }),
  );

  console.log(`Ingested ${candles.length} candles for ${symbol}, stored at ${key}`);
  return { status: 'ok', candleCount: candles.length, s3Key: key };
};

async function getApiKey(): Promise<string> {
  const result = await secretsManager.send(new GetSecretValueCommand({ SecretId: SECRET_NAME }));
  const secret = JSON.parse(result.SecretString || '{}');
  return secret.apiKey;
}

// Swap this out for your actual data provider. Example shown for Twelve Data.
// Free tier: 800 requests/day, plenty for a 5-minute schedule on one symbol.
async function fetchLatestCandles(symbol: string, interval: string, apiKey: string): Promise<Candle[]> {
  const url = `https://api.twelvedata.com/time_series?symbol=${symbol}&interval=${interval}&outputsize=5&apikey=${apiKey}`;

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Market data API error: ${res.status} ${res.statusText}`);
  }

  const data: any = await res.json();

  if (!data.values) {
    console.error('Unexpected API response shape:', data);
    return [];
  }

  return data.values
    .map((v: any) => ({
      timestamp: v.datetime,
      open: parseFloat(v.open),
      high: parseFloat(v.high),
      low: parseFloat(v.low),
      close: parseFloat(v.close),
      volume: parseFloat(v.volume || '0'),
    }))
    .reverse(); // API returns newest-first; we want oldest-first for indicator math
}
