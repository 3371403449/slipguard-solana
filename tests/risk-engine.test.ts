import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAttestationMemo,
  computeOhlcvMetrics,
  computeOptimalSplit,
  computeTradeFlowMetrics,
  estimateSinglePoolSlippage,
  evaluateGuardrails,
  type OhlcvCandle,
  type OnchainMintAudit,
  type PoolSnapshot
} from '../shared/risk-engine.js';

function makePool(overrides: Partial<PoolSnapshot> = {}): PoolSnapshot {
  return {
    address: 'pool1',
    name: 'MEME / SOL',
    dexId: 'raydium',
    baseMint: 'So11111111111111111111111111111111111111112',
    baseSymbol: 'MEME',
    baseName: 'Meme Token',
    quoteSymbol: 'SOL',
    priceUsd: 0.25,
    fdvUsd: 25_000_000,
    marketCapUsd: 25_000_000,
    reserveUsd: 400_000,
    vol24hUsd: 600_000,
    priceChange24hPct: 12.5,
    buys24h: 1200,
    sells24h: 900,
    poolCreatedAt: '2026-12-01T00:00:00Z',
    ...overrides
  };
}

function makeCleanAudit(overrides: Partial<OnchainMintAudit> = {}): OnchainMintAudit {
  return {
    mint: 'So11111111111111111111111111111111111111112',
    rpcReachable: true,
    tokenProgram: 'SPL Token',
    decimals: 6,
    supplyFormatted: 100_000_000,
    mintAuthority: null,
    freezeAuthority: null,
    top1HolderPct: 4.5,
    top10HolderPct: 22.0,
    largestHoldersCount: 20,
    ...overrides
  };
}

test('single-pool slippage strictly increases with trade size and breakeven exceeds round-trip cost', () => {
  const sSmall = estimateSinglePoolSlippage(500, 200_000, 25, 'raydium', 160);
  const sLarge = estimateSinglePoolSlippage(10_000, 200_000, 25, 'raydium', 160);

  assert.ok(sLarge.entryImpactBps > sSmall.entryImpactBps);
  assert.ok(sLarge.roundTripBps > sSmall.roundTripBps);
  assert.ok(sLarge.breakevenPct >= sLarge.roundTripPct);
});

test('multi-pool liquidity-weighted split strictly reduces slippage vs best single pool', () => {
  const p1 = makePool({ address: 'p1', dexId: 'raydium', reserveUsd: 200_000 });
  const p2 = makePool({ address: 'p2', dexId: 'orca', reserveUsd: 160_000 });
  const p3 = makePool({ address: 'p3', dexId: 'meteora', reserveUsd: 120_000 });

  const split = computeOptimalSplit(15_000, [p1, p2, p3], 160);
  assert.equal(split.allocations.length, 3);
  assert.ok(split.splitRoute.roundTripBps < split.singlePool.roundTripBps);
  assert.ok(split.bpsSaved > 100);
});

test('OHLCV metrics compute positive annualized vol, VaR95, and exact peak-to-trough max drawdown', () => {
  const baseTs = 1_765_000_000;
  // Climb to 120 then drop to 90 -> exact -25% drawdown, then recover to 108
  const closes = [
    100, 102, 105, 108, 112, 115, 120, 114, 106, 98, 90, 93, 97, 101, 104, 108,
    105, 102, 99, 103, 106, 109, 111, 107, 105, 103, 101, 98, 102, 106, 108, 110
  ];
  const candles: OhlcvCandle[] = closes.map((c, i) => ({
    ts: baseTs + i * 3600,
    open: c,
    high: c * 1.01,
    low: c * 0.99,
    close: c,
    volumeUsd: 50_000
  }));

  const m = computeOhlcvMetrics(candles);
  assert.equal(m.candleCount, closes.length);
  assert.ok(m.annVolPct > 20);
  assert.ok(m.var95Pct > 2);
  assert.equal(m.maxDrawdownPct, 25);
});

test('guardrails hard BLOCK active freeze authority, shallow liquidity < $15K, and > 85% top-10 concentration', () => {
  const cleanPool = makePool({ reserveUsd: 500_000 });
  const mildOhlcv = computeOhlcvMetrics([
    { ts: 1, open: 1, high: 1.02, low: 0.99, close: 1, volumeUsd: 10000 },
    { ts: 3601, open: 1, high: 1.02, low: 0.99, close: 1.01, volumeUsd: 10000 }
  ]);
  const flow = computeTradeFlowMetrics([{ ts: 't', kind: 'buy', volumeUsd: 1000, priceUsd: 1, txHash: 'x' }]);

  const evFreeze = evaluateGuardrails({
    pools: [cleanPool],
    ohlcv: mildOhlcv,
    tradeFlow: flow,
    mintAudit: makeCleanAudit({ freezeAuthority: 'BadAuth1111111111111111111111111111111' }),
    gtScore: 70,
    cexBasisPct: 0.2,
    solPriceUsd: 160,
    params: { tradeSizeUsd: 1000, maxSlippageBps: 150, riskBudgetUsd: 200 }
  });
  assert.equal(evFreeze.verdict, 'BLOCK');

  const evIlliquid = evaluateGuardrails({
    pools: [makePool({ reserveUsd: 9_000 })],
    ohlcv: mildOhlcv,
    tradeFlow: flow,
    mintAudit: makeCleanAudit(),
    gtScore: 55,
    cexBasisPct: null,
    solPriceUsd: 160,
    params: { tradeSizeUsd: 500, maxSlippageBps: 150, riskBudgetUsd: 200 }
  });
  assert.equal(evIlliquid.verdict, 'BLOCK');

  const evWhale = evaluateGuardrails({
    pools: [cleanPool],
    ohlcv: mildOhlcv,
    tradeFlow: flow,
    mintAudit: makeCleanAudit({ top10HolderPct: 91.2 }),
    gtScore: 55,
    cexBasisPct: null,
    solPriceUsd: 160,
    params: { tradeSizeUsd: 1000, maxSlippageBps: 150, riskBudgetUsd: 200 }
  });
  assert.equal(evWhale.verdict, 'BLOCK');
});

test('guardrails recommend CAP_SIZE when trade exceeds slippage or VaR budget and produce <= 180B memo', () => {
  const pool1 = makePool({ address: 'p1', reserveUsd: 360_000 });
  const pool2 = makePool({ address: 'p2', dexId: 'orca', reserveUsd: 240_000 });
  const ohlcv = computeOhlcvMetrics(
    Array.from({ length: 40 }, (_, i) => ({
      ts: 1_765_000_000 + i * 3600,
      open: 1,
      high: 1.03,
      low: 0.97,
      close: 1 + Math.sin(i / 2) * 0.04,
      volumeUsd: 30_000
    }))
  );
  const flow = computeTradeFlowMetrics([{ ts: 't', kind: 'buy', volumeUsd: 2000, priceUsd: 1, txHash: 'tx1' }]);

  const evAllow = evaluateGuardrails({
    pools: [pool1, pool2],
    ohlcv,
    tradeFlow: flow,
    mintAudit: makeCleanAudit(),
    gtScore: 82,
    cexBasisPct: 0.1,
    solPriceUsd: 160,
    params: { tradeSizeUsd: 1000, maxSlippageBps: 150, riskBudgetUsd: 400 }
  });
  assert.equal(evAllow.verdict, 'ALLOW');

  const evCap = evaluateGuardrails({
    pools: [pool1, pool2],
    ohlcv,
    tradeFlow: flow,
    mintAudit: makeCleanAudit(),
    gtScore: 82,
    cexBasisPct: 0.1,
    solPriceUsd: 160,
    params: { tradeSizeUsd: 3_000, maxSlippageBps: 150, riskBudgetUsd: 400 }
  });
  assert.equal(evCap.verdict, 'CAP_SIZE');
  assert.ok(evCap.maxSafeSizeUsd < 3_000 && evCap.maxSafeSizeUsd >= 1000);

  const memo = buildAttestationMemo({
    mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
    symbol: 'JUP',
    side: 'LONG',
    verdict: evAllow.verdict,
    tradeSizeUsd: 1000,
    roundTripBps: evAllow.routing.splitRoute.roundTripBps,
    var95Pct: ohlcv.var95Pct,
    riskScore: evAllow.riskScore,
    totalLiquidityUsd: evAllow.totalLiquidityUsd
  });
  assert.ok(Buffer.byteLength(memo, 'utf8') <= 180);
  assert.ok(memo.startsWith('SlipGuard/v1|JUP('));
});
