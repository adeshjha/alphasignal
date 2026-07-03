import { SQSEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { randomUUID } from 'crypto';

const client = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(client);
const sns = new SNSClient({});

const TABLE_NAME = process.env.TABLE_NAME!;
const ALERTS_TOPIC_ARN = process.env.ALERTS_TOPIC_ARN!;

interface Candle {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

// Triggered by SQS — one record per market data update pushed from ingestion Lambda
export const handler = async (event: SQSEvent) => {
  for (const record of event.Records) {
    const { symbol, allCandles } = JSON.parse(record.body) as {
      symbol: string;
      interval: string;
      candle: Candle;
      allCandles: Candle[];
    };

    // Find every active strategy watching this symbol, across all users
    const strategies = await getActiveStrategiesForSymbol(symbol);

    for (const strategy of strategies) {
      const signal = evaluateStrategy(strategy, allCandles);
      if (signal) {
        await saveSignal(strategy, symbol, signal, allCandles);
        await sendAlert(strategy, symbol, signal);
      }
    }
  }
};

async function getActiveStrategiesForSymbol(symbol: string) {
  // GSI1 pattern: GSI1PK = SYMBOL#<symbol>, GSI1SK = STRATEGY#<id>
  // Strategies-crud Lambda should also write GSI1PK/GSI1SK when active=true
  // (add this to createStrategy in strategies-crud/index.ts if not already present)
  const result = await ddb.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': `SYMBOL#${symbol}` },
    }),
  );
  return (result.Items || []).filter((s) => s.active);
}

type SignalDirection = 'BUY' | 'SELL';

function evaluateStrategy(strategy: any, candles: Candle[]): SignalDirection | null {
  switch (strategy.indicator) {
    case 'supertrend':
      return evaluateSuperTrend(candles, strategy.params);
    case 'ema_adx_cross':
      return evaluateEmaAdxCross(candles, strategy.params);
    default:
      console.warn(`Unknown indicator: ${strategy.indicator}`);
      return null;
  }
}

// --- SuperTrend implementation ---
// Params: { atrPeriod: number, multiplier: number }
// Port your exact Pine Script parameters here — this is a standard implementation,
// replace with your tuned version (filters, confirmation candles, etc.)
function evaluateSuperTrend(
  candles: Candle[],
  params: { atrPeriod?: number; multiplier?: number },
): SignalDirection | null {
  const atrPeriod = params.atrPeriod || 10;
  const multiplier = params.multiplier || 3;

  if (candles.length < atrPeriod + 2) return null;

  const trueRanges = calculateTrueRanges(candles);
  const atr = average(trueRanges.slice(-atrPeriod));

  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];

  const hl2 = (last.high + last.low) / 2;
  const upperBand = hl2 + multiplier * atr;
  const lowerBand = hl2 - multiplier * atr;

  const prevHl2 = (prev.high + prev.low) / 2;
  const prevUpperBand = prevHl2 + multiplier * atr;
  const prevLowerBand = prevHl2 - multiplier * atr;

  // Simplified trend flip detection — replace with your full stateful SuperTrend
  // (production version should persist prior trend direction in DynamoDB per symbol+strategy)
  if (prev.close <= prevUpperBand && last.close > upperBand) return 'BUY';
  if (prev.close >= prevLowerBand && last.close < lowerBand) return 'SELL';

  return null;
}

// --- EMA cross + ADX filter implementation ---
// Params: { emaFast: number, emaSlow: number, adxThreshold: number }
function evaluateEmaAdxCross(
  candles: Candle[],
  params: { emaFast?: number; emaSlow?: number; adxThreshold?: number },
): SignalDirection | null {
  const fastPeriod = params.emaFast || 9;
  const slowPeriod = params.emaSlow || 21;
  const adxThreshold = params.adxThreshold || 20;

  if (candles.length < slowPeriod + 2) return null;

  const closes = candles.map((c) => c.close);
  const emaFastSeries = calculateEMA(closes, fastPeriod);
  const emaSlowSeries = calculateEMA(closes, slowPeriod);
  const adx = calculateADX(candles, 14);

  const lastFast = emaFastSeries[emaFastSeries.length - 1];
  const prevFast = emaFastSeries[emaFastSeries.length - 2];
  const lastSlow = emaSlowSeries[emaSlowSeries.length - 1];
  const prevSlow = emaSlowSeries[emaSlowSeries.length - 2];

  if (adx < adxThreshold) return null; // filter out weak-trend chop, per your Pine Script logic

  if (prevFast <= prevSlow && lastFast > lastSlow) return 'BUY';
  if (prevFast >= prevSlow && lastFast < lastSlow) return 'SELL';

  return null;
}

// --- Shared indicator math helpers ---

function calculateTrueRanges(candles: Candle[]): number[] {
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const curr = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prev.close),
      Math.abs(curr.low - prev.close),
    );
    trs.push(tr);
  }
  return trs;
}

function calculateEMA(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const ema: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    ema.push(values[i] * k + ema[i - 1] * (1 - k));
  }
  return ema;
}

// Simplified ADX — good enough for a portfolio project; replace with a
// battle-tested library (e.g. `trading-signals` npm package) if you want
// exact parity with Pine Script's ta.adx().
function calculateADX(candles: Candle[], period: number): number {
  if (candles.length < period + 1) return 0;
  const trs = calculateTrueRanges(candles).slice(-period);
  const atr = average(trs);

  let plusDM = 0;
  let minusDM = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const up = candles[i].high - candles[i - 1].high;
    const down = candles[i - 1].low - candles[i].low;
    if (up > down && up > 0) plusDM += up;
    if (down > up && down > 0) minusDM += down;
  }

  const plusDI = (plusDM / atr) * 100;
  const minusDI = (minusDM / atr) * 100;
  const dx = (Math.abs(plusDI - minusDI) / (plusDI + minusDI || 1)) * 100;
  return dx;
}

function average(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / (values.length || 1);
}

async function saveSignal(strategy: any, symbol: string, direction: SignalDirection, candles: Candle[]) {
  const signalId = randomUUID();
  const lastCandle = candles[candles.length - 1];

  await ddb.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `SYMBOL#${symbol}`,
        SK: `SIGNAL#${new Date().toISOString()}`,
        GSI1PK: `USER#${strategy.userId}`,
        GSI1SK: `SIGNAL#${signalId}`,
        signalId,
        symbol,
        strategyId: strategy.strategyId,
        strategyName: strategy.name,
        direction,
        price: lastCandle.close,
        timestamp: lastCandle.timestamp,
        createdAt: new Date().toISOString(),
      },
    }),
  );
}

async function sendAlert(strategy: any, symbol: string, direction: SignalDirection) {
  await sns.send(
    new PublishCommand({
      TopicArn: ALERTS_TOPIC_ARN,
      Subject: `AlphaSignal: ${direction} signal on ${symbol}`,
      Message: `Strategy "${strategy.name}" fired a ${direction} signal on ${symbol}.`,
    }),
  );
}

// --- OPTIONAL: Bedrock confidence scoring (stretch goal) ---
// Only call this for signals you're about to alert on, to keep usage tiny.
// import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
// const bedrock = new BedrockRuntimeClient({});
// async function scoreSignalConfidence(candles: Candle[], direction: SignalDirection): Promise<number> {
//   const prompt = `Given the last 10 candles: ${JSON.stringify(candles.slice(-10))},
//     rate confidence (0-100) that a ${direction} signal here is reliable. Reply with just the number.`;
//   const response = await bedrock.send(new InvokeModelCommand({
//     modelId: 'anthropic.claude-3-haiku-20240307-v1:0',
//     body: JSON.stringify({ anthropic_version: 'bedrock-2023-05-31', max_tokens: 10,
//       messages: [{ role: 'user', content: prompt }] }),
//     contentType: 'application/json',
//   }));
//   const result = JSON.parse(new TextDecoder().decode(response.body));
//   return parseInt(result.content[0].text, 10);
// }
