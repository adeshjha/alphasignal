import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { randomUUID } from 'crypto';

const sfn = new SFNClient({});
const STATE_MACHINE_ARN = process.env.STATE_MACHINE_ARN!;

// POST /backtest  body: { strategyId, symbol, startDate, endDate }
export const handler = async (event: any) => {
  const body = JSON.parse(event.body || '{}');

  if (!body.strategyId || !body.symbol || !body.startDate || !body.endDate) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: 'strategyId, symbol, startDate, endDate are required' }),
    };
  }

  const execution = await sfn.send(
    new StartExecutionCommand({
      stateMachineArn: STATE_MACHINE_ARN,
      name: `backtest-${randomUUID()}`,
      input: JSON.stringify(body),
    }),
  );

  return {
    statusCode: 202,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ executionArn: execution.executionArn, status: 'started' }),
  };
};
