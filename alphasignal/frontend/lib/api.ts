// Minimal API client. Fill in NEXT_PUBLIC_API_URL from your CDK stack outputs.
// Auth token comes from Cognito (see lib/auth.ts).

const API_URL = process.env.NEXT_PUBLIC_API_URL || '';

export async function apiFetch(path: string, options: RequestInit = {}, idToken?: string) {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { Authorization: idToken } : {}),
      ...options.headers,
    },
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`API error ${res.status}: ${errBody}`);
  }

  return res.json();
}

export const listStrategies = (idToken: string) => apiFetch('/strategies', { method: 'GET' }, idToken);

export const createStrategy = (idToken: string, strategy: any) =>
  apiFetch('/strategies', { method: 'POST', body: JSON.stringify(strategy) }, idToken);

export const triggerBacktest = (
  idToken: string,
  payload: { strategyId: string; symbol: string; startDate: string; endDate: string },
) => apiFetch('/backtest', { method: 'POST', body: JSON.stringify(payload) }, idToken);
