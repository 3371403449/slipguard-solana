import React from 'react';
import type { CurvePoint, OhlcvCandle } from '@shared/risk-engine';

export function formatUsdPrice(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '$0.00';
  if (n >= 1000) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (n >= 1) return '$' + n.toFixed(3);
  if (n >= 0.001) return '$' + n.toFixed(5);
  return '$' + n.toPrecision(4);
}

export const OhlcvPriceChart: React.FC<{ candles: OhlcvCandle[]; maxDdPct: number }> = ({ candles, maxDdPct }) => {
  const W = 540;
  const H = 190;
  const padL = 72;
  const padR = 14;
  const padT = 16;
  const padB = 26;

  if (candles.length < 2) {
    return (
      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg">
        <text x={W / 2} y={H / 2} textAnchor="middle" fill="#8a9bb2" fontSize="12">
          Awaiting 72h hourly OHLCV candles from CoinGecko / GeckoTerminal...
        </text>
      </svg>
    );
  }

  const lows = candles.map((c) => c.low || c.close);
  const highs = candles.map((c) => c.high || c.close);
  const minP = Math.min(...lows);
  const maxP = Math.max(...highs);
  const span = Math.max(1e-12, maxP - minP);
  const yMin = minP - span * 0.08;
  const yMax = maxP + span * 0.08;

  const sx = (i: number) => padL + (i / (candles.length - 1)) * (W - padL - padR);
  const sy = (p: number) => H - padB - ((p - yMin) / (yMax - yMin)) * (H - padT - padB);

  const linePts = candles.map((c, i) => `${sx(i).toFixed(1)},${sy(c.close).toFixed(1)}`).join(' ');
  const areaPts = `${padL},${H - padB} ${linePts} ${sx(candles.length - 1).toFixed(1)},${H - padB}`;

  let peakIdx = 0;
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].close > candles[peakIdx].close) peakIdx = i;
  }

  const gridPrices = [yMin + (yMax - yMin) * 0.2, (yMin + yMax) * 0.5, yMin + (yMax - yMin) * 0.8];

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" aria-label="72h Hourly Price Chart">
      <defs>
        <linearGradient id="sgPriceFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#38bdf8" stopOpacity="0.01" />
        </linearGradient>
      </defs>
      {gridPrices.map((gp, idx) => {
        const y = sy(gp);
        return (
          <g key={idx}>
            <line x1={padL} x2={W - padR} y1={y} y2={y} stroke="#1b2533" strokeDasharray="3 3" />
            <text x={padL - 6} y={y + 3} textAnchor="end" fill="#8a9bb2" fontSize="10" className="num">
              {formatUsdPrice(gp)}
            </text>
          </g>
        );
      })}
      <polygon points={areaPts} fill="url(#sgPriceFill)" />
      <polyline fill="none" stroke="#38bdf8" strokeWidth="2" points={linePts} />
      <circle cx={sx(peakIdx)} cy={sy(candles[peakIdx].close)} r="3.5" fill="#f59e0b" />
      <circle
        cx={sx(candles.length - 1)}
        cy={sy(candles[candles.length - 1].close)}
        r="4"
        fill="#10b981"
        stroke="#080b10"
        strokeWidth="1.5"
      />
      <text x={padL} y={H - 8} fill="#5c6d84" fontSize="10">
        {candles.length}h ago
      </text>
      <text x={W - padR} y={H - 8} textAnchor="end" fill="#5c6d84" fontSize="10">
        Now ({formatUsdPrice(candles[candles.length - 1].close)}) · Window Max DD -{maxDdPct.toFixed(1)}%
      </text>
    </svg>
  );
};

export const SlippageImpactChart: React.FC<{
  curve: CurvePoint[];
  currentSizeUsd: number;
  maxSlippageBps: number;
}> = ({ curve, currentSizeUsd, maxSlippageBps }) => {
  const W = 540;
  const H = 190;
  const padL = 48;
  const padR = 16;
  const padT = 18;
  const padB = 26;

  if (!curve.length) return null;

  const maxPctCap = Math.max(
    (maxSlippageBps / 100) * 1.4,
    ...curve.map((c) => Math.min(25, Math.max(c.singlePct, c.splitPct)))
  );
  const yMax = Math.max(2, Math.min(30, maxPctCap * 1.1));
  const minLog = Math.log10(250);
  const maxLog = Math.log10(50000);

  const sx = (sz: number) => {
    const cl = Math.max(250, Math.min(50000, sz));
    return padL + ((Math.log10(cl) - minLog) / (maxLog - minLog)) * (W - padL - padR);
  };
  const sy = (pct: number) => {
    const cl = Math.max(0, Math.min(yMax, pct));
    return H - padB - (cl / yMax) * (H - padT - padB);
  };

  const singleLine = curve.map((c) => `${sx(c.sizeUsd).toFixed(1)},${sy(c.singlePct).toFixed(1)}`).join(' ');
  const splitLine = curve.map((c) => `${sx(c.sizeUsd).toFixed(1)},${sy(c.splitPct).toFixed(1)}`).join(' ');
  const limitY = sy(maxSlippageBps / 100);
  const curX = sx(currentSizeUsd);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" aria-label="Round-Trip Slippage Curve">
      {[0.25, 0.5, 0.75].map((f, idx) => {
        const val = yMax * f;
        const y = sy(val);
        return (
          <g key={idx}>
            <line x1={padL} x2={W - padR} y1={y} y2={y} stroke="#1b2533" />
            <text x={padL - 6} y={y + 3} textAnchor="end" fill="#8a9bb2" fontSize="10" className="num">
              {val.toFixed(1)}%
            </text>
          </g>
        );
      })}
      {[250, 1000, 5000, 10000, 50000].map((sz) => {
        const x = sx(sz);
        return (
          <text key={sz} x={x} y={H - 8} textAnchor="middle" fill="#8a9bb2" fontSize="10" className="num">
            ${sz >= 1000 ? `${sz / 1000}k` : sz}
          </text>
        );
      })}

      {/* Max Slippage Guardrail Line */}
      <line x1={padL} x2={W - padR} y1={limitY} y2={limitY} stroke="#f43f5e" strokeDasharray="4 4" strokeWidth="1.2" />
      <text x={padL + 6} y={Math.max(12, limitY - 4)} fill="#fda4af" fontSize="10">
        Guardrail Limit {(maxSlippageBps / 100).toFixed(2)}%
      </text>

      {/* Current Position Size Marker */}
      <line x1={curX} x2={curX} y1={padT} y2={H - padB} stroke="#38bdf8" strokeDasharray="2 2" strokeWidth="1.2" />

      {/* Curves */}
      <polyline fill="none" stroke="#f59e0b" strokeWidth="1.6" strokeDasharray="5 3" points={singleLine} />
      <polyline fill="none" stroke="#10b981" strokeWidth="2.2" points={splitLine} />

      <text x={W - padR} y={13} textAnchor="end" fill="#8a9bb2" fontSize="10">
        Dashed Amber: Single Pool · Solid Green: Optimal Split
      </text>
    </svg>
  );
};
