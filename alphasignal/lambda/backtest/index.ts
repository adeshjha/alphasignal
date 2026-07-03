import { S3Client, ListObjectsV2Command, GetObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

const s3 = new S3Client({});
const client = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.TABLE_NAME!;
const BUCKET = process.env.HISTORICAL_DATA_BUCKET!;

interface Candle {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface Trade {
  entryTime: string;
  entryPrice: number;
  exitTime: string;
  exitPrice: number;
  direction: 'BUY' | 'SELL';
  pnlPercent: number;
}

// Invoked by Step Functions with { strategyId, symbol, startDate, endDate }
export const handler = async (event: {
  strategyId: string;
  symbol: string;
  startDate: string;
  endDate: string;
}) => {
  const { strategyId, symbol, startDate, endDate } = event;

  const candles = await loadHistoricalCandles(symbol, startDate, endDate);
  if (candles.length < 30) {
    return { status: 'insufficient_data', candleCount: candles.length };
  }

  // NOTE: swap this stub for a call to the same evaluateStrategy logic used
  // in signal-engine/index.ts (extract to a shared lambda-layer or npm
  // package so backtest and live signals never drift apart)
  const trades = runSimpleBacktest(candles);

  const report = buildPerformanceReport(trades);

  const backtestId = `${strategyId}-${Date.now()}`;
  await ddb.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `BACKTEST#${backtestId}`,
        SK: 'RESULT',
        backtestId,
        strategyId,
        symbol,
        startDate,
        endDate,
        report,
        trades,
        createdAt: new Date().toISOString(),
      },
    }),
  );

  return { status: 'complete', backtestId, report };
};

async function loadHistoricalCandles(symbol: string, startDate: string, endDate: string): Promise<Candle[]> {
  const listResult = await s3.send(
    new ListObjectsV2Command({ Bucket: BUCKET, Prefix: `${symbol}/` }),
  );

  const relevantKeys = (listResult.Contents || [])
    .map((obj) => obj.Key!)
    .filter((key) => {
      const datePart = key.split('/')[1]; // symbol/YYYY-MM-DD/timestamp.json
      return datePart >= startDate && datePart <= endDate;
    });

  const allCandles: Candle[] = [];
  for (const key of relevantKeys) {
    const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    const body = await obj.Body!.transformToString();
    const candles: Candle[] = JSON.parse(body);
    allCandles.push(...candles);
  }

  return allCandles.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

// Simplified backtest loop — replace signal detection with your shared
// strategy evaluation logic (same functions used in signal-engine).
function runSimpleBacktest(candles: Candle[]): Trade[] {
  const trades: Trade[] = [];
  let position: { direction: 'BUY' | 'SELL'; entryPrice: number; entryTime: string } | null = null;

  for (let i = 20; i < candles.length; i++) {
    const window = candles.slice(0, i + 1);
    const last = window[window.length - 1];

    // Placeholder entry/exit logic — replace with real SuperTrend/EMA-ADX calls
    const shouldEnter = i % 15 === 0; // stub — DO NOT ship this, wire real strategy logic
    const shouldExit = position && i % 15 === 7;

    if (!position && shouldEnter) {
      position = { direction: 'BUY', entryPrice: last.close, entryTime: last.timestamp };
    } else if (position && shouldExit) {
      const pnlPercent = ((last.close - position.entryPrice) / position.entryPrice) * 100;
      trades.push({
        entryTime: position.entryTime,
        entryPrice: position.entryPrice,
        exitTime: last.timestamp,
        exitPrice: last.close,
        direction: position.direction,
        pnlPercent,
      });
      position = null;
    }
  }

  return trades;
}

function buildPerformanceReport(trades: Trade[]) {
  const wins = trades.filter((t) => t.pnlPercent > 0);
  const losses = trades.filter((t) => t.pnlPercent <= 0);

  const totalReturn = trades.reduce((sum, t) => sum + t.pnlPercent, 0);
  const winRate = trades.length ? (wins.length / trades.length) * 100 : 0;

  let equity = 100;
  let peak = 100;
  let maxDrawdown = 0;
  const equityCurve: { timestamp: string; equity: number }[] = [];

  for (const trade of trades) {
    equity *= 1 + trade.pnlPercent / 100;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, ((peak - equity) / peak) * 100);
    equityCurve.push({ timestamp: trade.exitTime, equity });
  }

  return {
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: Number(winRate.toFixed(2)),
    totalReturnPercent: Number(totalReturn.toFixed(2)),
    maxDrawdownPercent: Number(maxDrawdown.toFixed(2)),
    finalEquity: Number(equity.toFixed(2)),
    equityCurve,
  };
}
