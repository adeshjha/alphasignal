# AlphaSignal — Build Flow (Step by Step)

This is the complete step-by-step flow to build, deploy, and run AlphaSignal end to end.
Follow phases in order. Each phase builds on the last and is independently deployable/testable.

---

## Phase 0 — Prerequisites (Day 1)

```bash
# 1. Install AWS CLI (if not already installed)
curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "awscliv2.zip"
unzip awscliv2.zip
sudo ./aws/install

# 2. Configure AWS credentials (use an IAM user, NOT root account)
aws configure
# AWS Access Key ID: <your key>
# AWS Secret Access Key: <your secret>
# Default region: ap-south-1   (Mumbai — lowest latency from India, and matches most free-tier eligibility)
# Default output format: json

# 3. Install Node.js 20+ if not already installed
node -v   # should show v20.x or higher

# 4. Install AWS CDK globally
npm install -g aws-cdk
cdk --version

# 5. Bootstrap your AWS account for CDK (one-time per account/region)
cd infra
npm install
cdk bootstrap
```

**Immediately after this — set up AWS Budgets** (non-negotiable, do this before deploying anything):
1. Go to AWS Console → Billing → Budgets → Create budget
2. Set 3 alerts: $10, $25, $50 (email notification)
3. This is also codified in `infra/lib/alphasignal-stack.ts` (BudgetStack) so it deploys automatically — but set a manual one too as backup on day one.

---

## Phase 1 — Foundation (Weeks 1-3)

**Deploy the core infra:**
```bash
cd infra
cdk deploy AlphaSignalStack --require-approval never
```

This creates:
- Cognito User Pool + Client (auth)
- DynamoDB single-table (`AlphaSignalTable`)
- Lambda: `strategies-crud` (Create/Read/Update/Delete strategies + watchlists)
- API Gateway REST API with Cognito authorizer
- S3 + CloudFront for frontend hosting (empty bucket for now)

**Test it:**
```bash
# Get your Cognito User Pool ID and Client ID from stack outputs
cdk deploy AlphaSignalStack --outputs-file outputs.json
cat outputs.json

# Create a test user via CLI
aws cognito-idp sign-up \
  --client-id <YOUR_CLIENT_ID> \
  --username test@example.com \
  --password "TestPass123!"

aws cognito-idp admin-confirm-sign-up \
  --user-pool-id <YOUR_USER_POOL_ID> \
  --username test@example.com

# Get an auth token
aws cognito-idp initiate-auth \
  --client-id <YOUR_CLIENT_ID> \
  --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters USERNAME=test@example.com,PASSWORD="TestPass123!"

# Use the IdToken from the response to call your API
curl -X POST https://<API_ID>.execute-api.ap-south-1.amazonaws.com/prod/strategies \
  -H "Authorization: <IdToken>" \
  -H "Content-Type: application/json" \
  -d '{"name":"SuperTrend EMA","indicator":"supertrend","params":{"atrPeriod":10,"multiplier":3}}'
```

**Frontend shell (parallel track):**
```bash
cd frontend
npm install
npm run dev
# Visit http://localhost:3000 — design tokens are already wired in tailwind.config.ts
```

---

## Phase 2 — Data Pipeline (Weeks 4-6)

**Deploy the ingestion pipeline:**
```bash
cd infra
cdk deploy AlphaSignalStack
```
(the stack already includes Phase 2 resources — EventBridge Scheduler, SQS, market-data-ingest Lambda — see "Deploying everything at once" note at the bottom)

**Get a free market data API key** (pick one, both have generous free tiers):
- Twelve Data: https://twelvedata.com (800 requests/day free)
- Binance public API: no key needed for public market data, good for crypto

```bash
# Store your API key in Secrets Manager (never hardcode it)
aws secretsmanager create-secret \
  --name alphasignal/market-data-api-key \
  --secret-string '{"apiKey":"YOUR_KEY_HERE"}'
```

**Test ingestion manually:**
```bash
aws lambda invoke \
  --function-name AlphaSignal-MarketDataIngest \
  --payload '{"symbol":"XAUUSD","interval":"5min"}' \
  response.json
cat response.json

# Check data landed in S3
aws s3 ls s3://alphasignal-historical-data-<your-account-id>/
```

**Verify the schedule is running:**
```bash
aws scheduler get-schedule --name AlphaSignal-MarketDataSchedule
# Check CloudWatch Logs for the Lambda after a few minutes
aws logs tail /aws/lambda/AlphaSignal-MarketDataIngest --follow
```

---

## Phase 3 — Strategy + Signal Engine (Weeks 7-10)

This is where your Pine Script logic gets ported. The `lambda/signal-engine/index.ts` file has SuperTrend and EMA/ADX cross implementations already scaffolded — port your exact parameters/logic from your existing Pine Script strategies here.

```bash
# After editing lambda/signal-engine/index.ts with your real strategy logic:
cd infra
cdk deploy AlphaSignalStack

# Test signal generation manually
aws lambda invoke \
  --function-name AlphaSignal-SignalEngine \
  --payload '{"symbol":"XAUUSD","strategyId":"<strategy-id-from-phase-1-test>"}' \
  response.json
cat response.json
```

**Wire up alerts:**
```bash
# Confirm your SNS email subscription (check your inbox after first deploy)
aws sns list-subscriptions

# Test an alert manually
aws sns publish \
  --topic-arn <SNS_TOPIC_ARN_FROM_OUTPUTS> \
  --message "TEST: BUY signal on XAUUSD at 2385.50"
```

---

## Phase 4 — Backtesting (Weeks 11-15)

```bash
cd infra
cdk deploy AlphaSignalStack
# This adds the Step Functions state machine for backtest orchestration

# Trigger a backtest
aws stepfunctions start-execution \
  --state-machine-arn <BACKTEST_STATE_MACHINE_ARN> \
  --input '{"strategyId":"<id>","symbol":"XAUUSD","startDate":"2025-01-01","endDate":"2025-06-01"}'

# Check status
aws stepfunctions describe-execution --execution-arn <execution-arn-from-above>
```

Backtest results land in DynamoDB under `PK: BACKTEST#<id>` — build the results dashboard in `frontend/app/backtest/[id]/page.tsx` to visualize equity curve + win rate.

---

## Phase 5 — Polish + Stretch Goals (Weeks 16-20)

- IaC is already CDK from day one (you get this for free by following this guide) — document your architecture decisions as you go, not at the end
- WebSocket live updates: add an API Gateway WebSocket API (separate CDK construct, `infra/lib/websocket-stack.ts` stub included)
- Bedrock signal scoring: only invoke on high-confidence signals to keep cost near zero — see commented-out example in `lambda/signal-engine/index.ts`

---

## Phase 6 — Launch (Weeks 20-24)

```bash
# Point your domain (Route 53)
cd infra
cdk deploy AlphaSignalStack --context domainName=alphasignal.yourdomain.com

# Final deploy checklist:
aws budgets describe-budgets --account-id <your-account-id>   # confirm budget alerts active
aws cloudwatch describe-alarms                                  # confirm alarms active
```

---

## Deploying everything at once (after you've reviewed each phase)

Once you're comfortable with the stack, you don't have to deploy phase-by-phase — `cdk deploy AlphaSignalStack` deploys whatever is currently in `alphasignal-stack.ts`. The phased approach above is for **understanding and testing incrementally**, which also happens to mirror AWS cert exam domains (IAM/Cognito → Lambda/API Gateway → DynamoDB → EventBridge/SQS/SNS → Step Functions → monitoring/cost).

## Tearing down (if you need to stop everything / avoid charges)

```bash
cd infra
cdk destroy AlphaSignalStack
# Manually empty and delete S3 buckets if CDK leaves them (retained by default for safety)
aws s3 rm s3://alphasignal-historical-data-<account-id> --recursive
```

## Cost monitoring habit (do this weekly)

```bash
aws ce get-cost-and-usage \
  --time-period Start=$(date -d '30 days ago' +%Y-%m-%d),End=$(date +%Y-%m-%d) \
  --granularity DAILY \
  --metrics UnblendedCost
```
