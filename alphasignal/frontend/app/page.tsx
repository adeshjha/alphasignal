'use client';

import { useEffect, useRef } from 'react';
import { createChart, ColorType } from 'lightweight-charts';

// This page demonstrates the design system + chart wiring.
// Wire real data by calling GET /strategies and GET signals from your API
// (see infra outputs for the API URL, and lib/api.ts for a fetch helper stub).

export default function DashboardPage() {
  const chartContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!chartContainerRef.current) return;

    const chart = createChart(chartContainerRef.current, {
      layout: {
        background: { type: ColorType.Solid, color: '#12181F' },
        textColor: '#7A8794',
        fontFamily: 'JetBrains Mono, monospace',
      },
      grid: {
        vertLines: { color: '#232C36' },
        horzLines: { color: '#232C36' },
      },
      width: chartContainerRef.current.clientWidth,
      height: 400,
    });

    const candleSeries = (chart as any).addCandlestickSeries({
      upColor: '#00D68F',
      downColor: '#FF4757',
      borderVisible: false,
      wickUpColor: '#00D68F',
      wickDownColor: '#FF4757',
    });

    // Placeholder data — replace with real candles from your API
    candleSeries.setData([
      { time: '2026-06-01', open: 2380, high: 2395, low: 2375, close: 2390 },
      { time: '2026-06-02', open: 2390, high: 2400, low: 2385, close: 2385 },
      { time: '2026-06-03', open: 2385, high: 2410, low: 2380, close: 2405 },
    ]);

    return () => chart.remove();
  }, []);

  return (
    <main className="min-h-screen bg-background p-6">
      <header className="mb-6 flex items-center justify-between border-b border-border pb-4">
        <h1 className="text-xl font-semibold tracking-tight">AlphaSignal</h1>
        <div className="flex items-center gap-4 text-sm text-textMuted">
          <span className="numeric">XAUUSD</span>
          <span className="rounded bg-surface px-2 py-1 text-buy numeric">+0.42%</span>
        </div>
      </header>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <section className="lg:col-span-2 rounded border border-border bg-surface p-4">
          <h2 className="mb-3 text-sm font-medium text-textMuted">Price / Signals</h2>
          <div ref={chartContainerRef} />
        </section>

        <section className="rounded border border-border bg-surface p-4">
          <h2 className="mb-3 text-sm font-medium text-textMuted">Recent Signals</h2>
          <ul className="space-y-2">
            <SignalRow direction="BUY" symbol="XAUUSD" price={2385.4} time="09:15" />
            <SignalRow direction="SELL" symbol="XAUUSD" price={2401.2} time="08:40" />
          </ul>
        </section>
      </div>
    </main>
  );
}

function SignalRow({
  direction,
  symbol,
  price,
  time,
}: {
  direction: 'BUY' | 'SELL';
  symbol: string;
  price: number;
  time: string;
}) {
  const color = direction === 'BUY' ? 'text-buy' : 'text-sell';
  return (
    <li className="flex items-center justify-between rounded bg-background px-3 py-2 text-sm">
      <span className={`font-mono font-semibold ${color}`}>{direction}</span>
      <span className="numeric text-textPrimary">{symbol}</span>
      <span className="numeric text-textMuted">{price.toFixed(2)}</span>
      <span className="numeric text-textMuted">{time}</span>
    </li>
  );
}
