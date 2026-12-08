/**
 * SlipGuard Pure Financial Risk, Multi-Pool Slippage & Execution Guardrail Engine.
 * Shared verbatim by both Node/Express backend (for Solana Actions & API audits)
 * and the React client (for 0-drift instant parameter recalculation).
 */

export interface PoolSnapshot {
  address: string;
  name: string;
  dexId: string;
  baseMint: string;
  baseSymbol: string;
  baseName: string;
  quoteSymbol: string;
  priceUsd: number;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  reserveUsd: number;
  vol24hUsd: number;
  priceChange24hPct: number | null;
  buys24h: number;
  sells24h: number;
  poolCreatedAt: string | null;
  feeBps?: number;
}

export interface OhlcvCandle {
  ts: number; // unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volumeUsd: number;
}

export interface TradeTick {
  ts: string;
  kind: 'buy' | 'sell';
  volumeUsd: number;
  priceUsd: number;
  txHash: string;
}

export interface OnchainMintAudit {
  mint: string;
  rpcReachable: boolean;
  tokenProgram: 'SPL Token' | 'Token-2022' | 'Unknown';
  decimals: number | null;
  supplyFormatted: number | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  top1HolderPct: number | null;
  top10HolderPct: number | null;
  largestHoldersCount: number;
  isStableOrRwa?: boolean;
  error?: string;
}

export interface RiskParams {
  tradeSizeUsd: number;
  maxSlippageBps: number;
  riskBudgetUsd: number;
}

export interface SplitAllocation {
  poolAddress: string;
  dexId: string;
  weightPct: number;
  amountUsd: number;
  reserveUsd: number;
  feeBps: number;
  roundTripBps: number;
}

export interface SlippageResult {
  entryImpactBps: number;
  exitImpactBps: number;
  lpFeeRoundTripBps: number;
  gasRoundTripBps: number;
  roundTripBps: number;
  roundTripPct: number;
  breakevenPct: number;
}

export interface SplitRouteSummary {
  singlePool: SlippageResult;
  splitRoute: SlippageResult;
  bpsSaved: number;
  allocations: SplitAllocation[];
}

export interface OhlcvRiskMetrics {
  candleCount: number;
  annVolPct: number;
  var95Pct: number; // 24h 95% Historical Value-at-Risk (positive magnitude %)
  maxDrawdownPct: number; // peak-to-trough drawdown over window (positive %)
  change24hPct: number | null;
  highPrice: number;
  lowPrice: number;
  lastPrice: number;
}

export interface TradeFlowMetrics {
  sampleCount: number;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  netFlowUsd: number;
  buyPressurePct: number;
  avgTradeUsd: number;
}

export type Verdict = 'ALLOW' | 'CAP_SIZE' | 'BLOCK';

export interface CheckItem {
  id: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  detail: string;
}

export interface CurvePoint {
  sizeUsd: number;
  singleBps: number;
  splitBps: number;
  singlePct: number;
  splitPct: number;
}

export interface GuardrailEvaluation {
  verdict: Verdict;
  riskScore: number; // 0..100 (100 = safest)
  scoreBreakdown: {
    liquidity: number; // 0..30
    onchain: number; // 0..30
    volatility: number; // 0..25
    flowAndBasis: number; // 0..15
  };
  totalLiquidityUsd: number;
  totalVol24hUsd: number;
  volToLiqRatio: number;
  maxSafeSizeUsd: number;
  maxSlippageSizeUsd: number;
  maxVarSizeUsd: number;
  expectedVarLossUsd: number;
  routing: SplitRouteSummary;
  checks: CheckItem[];
  blockers: string[];
  warnings: string[];
  slippageCurve: CurvePoint[];
}

export interface GuardrailInput {
  pools: PoolSnapshot[];
  ohlcv: OhlcvRiskMetrics;
  tradeFlow: TradeFlowMetrics;
  mintAudit: OnchainMintAudit;
  gtScore: number | null;
  cexBasisPct: number | null;
  solPriceUsd: number;
  params: RiskParams;
}

const KNOWN_SAFE_FREEZE_SYMBOLS = new Set(['USDC', 'USDT', 'PYUSD', 'USDS', 'FDUSD', 'EURC', 'USDG']);

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Infer default pool LP fee (bps) and concentrated-liquidity effective depth factor. */
export function poolModelConfig(dexId: string, overrideFeeBps?: number): { depthFactor: number; feeBps: number } {
  const d = (dexId || '').toLowerCase();
  const isClmm = d.includes('orca') || d.includes('whirlpool') || d.includes('clmm') || d.includes('dlmm') || d.includes('meteora');
  const defaultFee = d.includes('pumpswap') || d.includes('pump-fun') ? 25 : isClmm ? 20 : 25;
  return {
    depthFactor: isClmm ? 0.85 : 1.0,
    feeBps: overrideFeeBps != null && overrideFeeBps >= 0 ? overrideFeeBps : defaultFee
  };
}

/** Effective one-side USD liquidity depth of a pool. */
export function effectiveDepthUsd(pool: Pick<PoolSnapshot, 'reserveUsd' | 'dexId' | 'feeBps'>): number {
  const { depthFactor } = poolModelConfig(pool.dexId, pool.feeBps);
  return Math.max(1, (Math.max(0, pool.reserveUsd) / 2) * depthFactor);
}

/**
 * Constant-product round-trip slippage, LP fee, Solana priority fee, and required breakeven move.
 */
export function estimateSinglePoolSlippage(
  tradeSizeUsd: number,
  reserveUsd: number,
  feeBps = 25,
  dexId = 'raydium',
  solPriceUsd = 150
): SlippageResult {
  const size = Math.max(0, tradeSizeUsd);
  const { depthFactor, feeBps: modelFee } = poolModelConfig(dexId, feeBps);
  const effDepth = Math.max(1, (Math.max(0, reserveUsd) / 2) * depthFactor);

  if (size === 0) {
    const roundFee = 2 * modelFee;
    return {
      entryImpactBps: 0,
      exitImpactBps: 0,
      lpFeeRoundTripBps: roundFee,
      gasRoundTripBps: 0,
      roundTripBps: roundFee,
      roundTripPct: round2(roundFee / 100),
      breakevenPct: round2((1 / Math.pow(1 - modelFee / 10000, 2) - 1) * 100)
    };
  }

  // Constant-product execution price impact on entry and immediate exit
  const entryImpact = size / (effDepth + size);
  const exitImpact = size / (effDepth + size);
  const entryImpactBps = round1(entryImpact * 10000);
  const exitImpactBps = round1(exitImpact * 10000);
  const lpFeeRoundTripBps = round1(2 * modelFee);
  // ~0.00025 SOL priority + base fee per leg -> 0.0005 SOL round-trip
  const gasUsdRoundTrip = 0.0005 * Math.max(10, solPriceUsd);
  const gasRoundTripBps = round1((gasUsdRoundTrip / size) * 10000);

  const roundTripBps = round1(entryImpactBps + exitImpactBps + lpFeeRoundTripBps + gasRoundTripBps);
  const roundTripPct = round2(roundTripBps / 100);

  const legCostEntry = clamp(entryImpact + modelFee / 10000, 0, 0.98);
  const legCostExit = clamp(exitImpact + modelFee / 10000, 0, 0.98);
  const netRetention = (1 - legCostEntry) * (1 - legCostExit);
  const breakevenPct = round2(((1 / Math.max(0.01, netRetention) - 1) * 100) + (gasUsdRoundTrip / size) * 100);

  return {
    entryImpactBps,
    exitImpactBps,
    lpFeeRoundTripBps,
    gasRoundTripBps,
    roundTripBps,
    roundTripPct,
    breakevenPct
  };
}

/**
 * Computes optimal liquidity-weighted split across up to top 5 active pools for the same mint.
 * Allocating weight_i = effDepth_i / sum(effDepth) minimizes quadratic AMM price impact across pools.
 */
export function computeOptimalSplit(
  tradeSizeUsd: number,
  pools: PoolSnapshot[],
  solPriceUsd = 150
): SplitRouteSummary {
  const size = Math.max(0, tradeSizeUsd);
  const active = pools
    .filter((p) => p.reserveUsd > 0)
    .slice()
    .sort((a, b) => effectiveDepthUsd(b) - effectiveDepthUsd(a))
    .slice(0, 5);

  if (active.length === 0) {
    const empty = estimateSinglePoolSlippage(size, 0, 25, 'raydium', solPriceUsd);
    return { singlePool: empty, splitRoute: empty, bpsSaved: 0, allocations: [] };
  }

  const bestSingle = active[0];
  const singleFee = poolModelConfig(bestSingle.dexId, bestSingle.feeBps).feeBps;
  const singlePool = estimateSinglePoolSlippage(size, bestSingle.reserveUsd, singleFee, bestSingle.dexId, solPriceUsd);

  if (active.length === 1 || size === 0) {
    return {
      singlePool,
      splitRoute: singlePool,
      bpsSaved: 0,
      allocations: [
        {
          poolAddress: bestSingle.address,
          dexId: bestSingle.dexId,
          weightPct: 100,
          amountUsd: round2(size),
          reserveUsd: bestSingle.reserveUsd,
          feeBps: singleFee,
          roundTripBps: singlePool.roundTripBps
        }
      ]
    };
  }

  const depths = active.map(effectiveDepthUsd);
  const totalDepth = depths.reduce((acc, d) => acc + d, 0);

  let weightedEntry = 0;
  let weightedExit = 0;
  let weightedLpFee = 0;
  const allocations: SplitAllocation[] = active.map((p, idx) => {
    const weight = depths[idx] / totalDepth;
    const allocUsd = size * weight;
    const cfg = poolModelConfig(p.dexId, p.feeBps);
    const legSlip = allocUsd / (depths[idx] + allocUsd);
    weightedEntry += weight * legSlip;
    weightedExit += weight * legSlip;
    weightedLpFee += weight * 2 * cfg.feeBps;
    const legEval = estimateSinglePoolSlippage(allocUsd, p.reserveUsd, cfg.feeBps, p.dexId, solPriceUsd);
    return {
      poolAddress: p.address,
      dexId: p.dexId,
      weightPct: round1(weight * 100),
      amountUsd: round2(allocUsd),
      reserveUsd: p.reserveUsd,
      feeBps: cfg.feeBps,
      roundTripBps: legEval.roundTripBps
    };
  });

  const gasUsdRoundTrip = 0.0005 * Math.max(10, solPriceUsd);
  const gasRoundTripBps = round1((gasUsdRoundTrip / size) * 10000);
  const entryImpactBps = round1(weightedEntry * 10000);
  const exitImpactBps = round1(weightedExit * 10000);
  const lpFeeRoundTripBps = round1(weightedLpFee);
  const roundTripBps = round1(entryImpactBps + exitImpactBps + lpFeeRoundTripBps + gasRoundTripBps);
  const legFeeFrac = lpFeeRoundTripBps / 20000;
  const ret = (1 - clamp(weightedEntry + legFeeFrac, 0, 0.98)) * (1 - clamp(weightedExit + legFeeFrac, 0, 0.98));
  const breakevenPct = round2(((1 / Math.max(0.01, ret) - 1) * 100) + (gasUsdRoundTrip / size) * 100);

  const splitRoute: SlippageResult = {
    entryImpactBps,
    exitImpactBps,
    lpFeeRoundTripBps,
    gasRoundTripBps,
    roundTripBps,
    roundTripPct: round2(roundTripBps / 100),
    breakevenPct
  };

  return {
    singlePool,
    splitRoute,
    bpsSaved: round1(Math.max(0, singlePool.roundTripBps - splitRoute.roundTripBps)),
    allocations
  };
}

/**
 * Compute realized volatility, 24h 95% Historical VaR, and max drawdown from hourly OHLCV candles.
 */
export function computeOhlcvMetrics(candles: OhlcvCandle[]): OhlcvRiskMetrics {
  const valid = candles
    .filter((c) => Number.isFinite(c.close) && c.close > 0)
    .slice()
    .sort((a, b) => a.ts - b.ts);

  if (valid.length < 2) {
    const px = valid[0]?.close ?? 0;
    return {
      candleCount: valid.length,
      annVolPct: 0,
      var95Pct: 12,
      maxDrawdownPct: 0,
      change24hPct: null,
      highPrice: valid[0]?.high ?? px,
      lowPrice: valid[0]?.low ?? px,
      lastPrice: px
    };
  }

  const logRets: number[] = [];
  for (let i = 1; i < valid.length; i++) {
    logRets.push(Math.log(valid[i].close / valid[i - 1].close));
  }
  const mean = logRets.reduce((s, x) => s + x, 0) / logRets.length;
  const variance = logRets.reduce((s, x) => s + (x - mean) * (x - mean), 0) / Math.max(1, logRets.length - 1);
  const hourlyVol = Math.sqrt(variance);
  const annVolPct = round1(hourlyVol * Math.sqrt(24 * 365) * 100);

  // Rolling 24h simple returns when >= 30 hourly bars exist; else scaled hourly 5th percentile
  let var95Pct = 0;
  if (valid.length >= 30) {
    const r24: number[] = [];
    for (let i = 24; i < valid.length; i++) {
      r24.push((valid[i].close - valid[i - 24].close) / valid[i - 24].close);
    }
    r24.sort((a, b) => a - b);
    const idx = Math.floor(r24.length * 0.05);
    var95Pct = round2(clamp(Math.abs(Math.min(0, r24[idx])) * 100, 1.5, 90));
  } else {
    const sorted = logRets.slice().sort((a, b) => a - b);
    const q5 = sorted[Math.floor(sorted.length * 0.05)];
    const scaled = Math.max(Math.abs(Math.min(0, q5)) * Math.sqrt(24), 1.645 * hourlyVol * Math.sqrt(24));
    var95Pct = round2(clamp(scaled * 100, 1.5, 90));
  }

  // Max drawdown across window
  let peak = valid[0].close;
  let maxDd = 0;
  let highPrice = valid[0].high || valid[0].close;
  let lowPrice = valid[0].low || valid[0].close;
  for (const c of valid) {
    if (c.close > peak) peak = c.close;
    const dd = (peak - c.close) / peak;
    if (dd > maxDd) maxDd = dd;
    if ((c.high || c.close) > highPrice) highPrice = c.high || c.close;
    if ((c.low || c.close) < lowPrice && (c.low || c.close) > 0) lowPrice = c.low || c.close;
  }

  const refIdx = Math.max(0, valid.length - 25);
  const change24hPct = round2(((valid[valid.length - 1].close - valid[refIdx].close) / valid[refIdx].close) * 100);

  return {
    candleCount: valid.length,
    annVolPct,
    var95Pct,
    maxDrawdownPct: round2(maxDd * 100),
    change24hPct,
    highPrice,
    lowPrice,
    lastPrice: valid[valid.length - 1].close
  };
}

/** Aggregate live recent trade ticks into buy/sell pressure metrics. */
export function computeTradeFlowMetrics(trades: TradeTick[]): TradeFlowMetrics {
  if (!trades.length) {
    return { sampleCount: 0, buyVolumeUsd: 0, sellVolumeUsd: 0, netFlowUsd: 0, buyPressurePct: 50, avgTradeUsd: 0 };
  }
  let buyVolumeUsd = 0;
  let sellVolumeUsd = 0;
  for (const t of trades) {
    const v = Math.max(0, Number(t.volumeUsd) || 0);
    if (t.kind === 'buy') buyVolumeUsd += v;
    else sellVolumeUsd += v;
  }
  const total = buyVolumeUsd + sellVolumeUsd;
  return {
    sampleCount: trades.length,
    buyVolumeUsd: round2(buyVolumeUsd),
    sellVolumeUsd: round2(sellVolumeUsd),
    netFlowUsd: round2(buyVolumeUsd - sellVolumeUsd),
    buyPressurePct: total > 0 ? round1((buyVolumeUsd / total) * 100) : 50,
    avgTradeUsd: round2(total / trades.length)
  };
}

/**
 * Full pre-trade guardrail audit combining CoinGecko pool depth, OHLCV tail risk,
 * live order flow, and real-time Solana Mainnet RPC mint & holder checks.
 */
export function evaluateGuardrails(input: GuardrailInput): GuardrailEvaluation {
  const { pools, ohlcv, tradeFlow, mintAudit, gtScore, cexBasisPct, solPriceUsd, params } = input;
  const primary = pools[0];
  const isStable = Boolean(
    mintAudit.isStableOrRwa || (primary && KNOWN_SAFE_FREEZE_SYMBOLS.has(primary.baseSymbol.toUpperCase()))
  );

  // Deduplicate pools by address and compute aggregate liquidity & volume
  const seen = new Set<string>();
  const uniqPools = pools.filter((p) => {
    if (seen.has(p.address)) return false;
    seen.add(p.address);
    return true;
  });
  const totalLiquidityUsd = round2(uniqPools.reduce((s, p) => s + Math.max(0, p.reserveUsd), 0));
  const totalVol24hUsd = round2(uniqPools.reduce((s, p) => s + Math.max(0, p.vol24hUsd), 0));
  const volToLiqRatio = totalLiquidityUsd > 0 ? round2(totalVol24hUsd / totalLiquidityUsd) : 0;

  const routing = computeOptimalSplit(params.tradeSizeUsd, uniqPools, solPriceUsd);

  // 1. Liquidity Depth Score (0..30)
  let liquidityScore = 0;
  if (totalLiquidityUsd >= 1_000_000) liquidityScore = 24;
  else if (totalLiquidityUsd >= 250_000) liquidityScore = 20;
  else if (totalLiquidityUsd >= 75_000) liquidityScore = 15;
  else if (totalLiquidityUsd >= 25_000) liquidityScore = 9;
  else if (totalLiquidityUsd >= 10_000) liquidityScore = 4;
  if (routing.splitRoute.roundTripBps <= params.maxSlippageBps * 0.5) liquidityScore += 6;
  else if (routing.splitRoute.roundTripBps <= params.maxSlippageBps) liquidityScore += 3;
  liquidityScore = clamp(liquidityScore, 0, 30);

  // 2. On-Chain Authority & Holder Concentration Score (0..30)
  let onchainScore = mintAudit.rpcReachable ? 30 : 18;
  if (mintAudit.freezeAuthority && !isStable) onchainScore -= 24;
  if (mintAudit.mintAuthority && !isStable) onchainScore -= 8;
  if (mintAudit.top10HolderPct != null) {
    if (mintAudit.top10HolderPct > 85) onchainScore -= 16;
    else if (mintAudit.top10HolderPct > 60) onchainScore -= 8;
    else if (mintAudit.top10HolderPct > 40) onchainScore -= 3;
  }
  if (gtScore != null && gtScore < 45) onchainScore -= 5;
  onchainScore = clamp(onchainScore, 0, 30);

  // 3. Realized Volatility & Drawdown Score (0..25)
  let volatilityScore = 25;
  if (ohlcv.var95Pct > 35) volatilityScore -= 12;
  else if (ohlcv.var95Pct > 20) volatilityScore -= 7;
  else if (ohlcv.var95Pct > 10) volatilityScore -= 3;
  if (ohlcv.maxDrawdownPct > 45) volatilityScore -= 10;
  else if (ohlcv.maxDrawdownPct > 25) volatilityScore -= 5;
  volatilityScore = clamp(volatilityScore, 0, 25);

  // 4. Flow & CEX/CoinGecko Basis Score (0..15)
  let flowAndBasisScore = 11;
  if (tradeFlow.sampleCount > 0) {
    if (tradeFlow.buyPressurePct >= 45 && tradeFlow.buyPressurePct <= 72) flowAndBasisScore += 2;
    else if (tradeFlow.buyPressurePct < 25) flowAndBasisScore -= 4;
  }
  if (cexBasisPct != null) {
    if (Math.abs(cexBasisPct) <= 1.0) flowAndBasisScore += 2;
    else if (Math.abs(cexBasisPct) > 4.0) flowAndBasisScore -= 5;
  }
  if (volToLiqRatio > 0.2 && volToLiqRatio < 15) flowAndBasisScore += 1;
  flowAndBasisScore = clamp(flowAndBasisScore, 0, 15);

  const riskScore = Math.round(liquidityScore + onchainScore + volatilityScore + flowAndBasisScore);

  // Solve max trade size keeping split round-trip slippage <= maxSlippageBps
  let lo = 0;
  let hi = Math.max(50_000, totalLiquidityUsd);
  for (let iter = 0; iter < 32; iter++) {
    const mid = (lo + hi) / 2;
    const rt = computeOptimalSplit(mid, uniqPools, solPriceUsd).splitRoute.roundTripBps;
    if (rt <= params.maxSlippageBps) lo = mid;
    else hi = mid;
  }
  const maxSlippageSizeUsd = Math.floor(lo / 25) * 25;
  const maxVarSizeUsd =
    ohlcv.var95Pct > 0 ? Math.floor(((params.riskBudgetUsd / (ohlcv.var95Pct / 100)) / 25)) * 25 : 50_000;
  const maxSafeSizeUsd = Math.max(0, Math.min(maxSlippageSizeUsd, maxVarSizeUsd));
  const expectedVarLossUsd = round2(params.tradeSizeUsd * (ohlcv.var95Pct / 100));

  // Hard Guardrail Checks
  const blockers: string[] = [];
  const warnings: string[] = [];
  const checks: CheckItem[] = [];

  if (mintAudit.rpcReachable) {
    if (mintAudit.freezeAuthority && !isStable) {
      blockers.push('Active Freeze Authority on non-stablecoin mint (creator can freeze buyer wallets)');
      checks.push({ id: 'freeze', label: 'Freeze Authority', status: 'FAIL', detail: `Active (${mintAudit.freezeAuthority.slice(0, 6)}...)` });
    } else {
      checks.push({
        id: 'freeze',
        label: 'Freeze Authority',
        status: 'PASS',
        detail: mintAudit.freezeAuthority ? 'Expected (Regulated Stable/RWA)' : 'Revoked (None)'
      });
    }

    if (mintAudit.mintAuthority && !isStable) {
      warnings.push('Active Mint Authority detected (supply is not capped)');
      checks.push({ id: 'mint', label: 'Mint Authority', status: 'WARN', detail: `Active (${mintAudit.mintAuthority.slice(0, 6)}...)` });
    } else {
      checks.push({
        id: 'mint',
        label: 'Mint Authority',
        status: 'PASS',
        detail: mintAudit.mintAuthority ? 'Authorized Issuer' : 'Revoked (Fixed Supply)'
      });
    }

    if (mintAudit.top10HolderPct != null) {
      if (mintAudit.top10HolderPct > 85 && !isStable) {
        blockers.push(`Extreme holder concentration: Top-10 wallets control ${mintAudit.top10HolderPct.toFixed(1)}%`);
        checks.push({ id: 'holders', label: 'Top-10 Concentration', status: 'FAIL', detail: `${mintAudit.top10HolderPct.toFixed(1)}% (>85% ceiling)` });
      } else if (mintAudit.top10HolderPct > 55 && !isStable) {
        warnings.push(`Elevated Top-10 concentration (${mintAudit.top10HolderPct.toFixed(1)}%)`);
        checks.push({ id: 'holders', label: 'Top-10 Concentration', status: 'WARN', detail: `${mintAudit.top10HolderPct.toFixed(1)}%` });
      } else {
        checks.push({ id: 'holders', label: 'Top-10 Concentration', status: 'PASS', detail: `${mintAudit.top10HolderPct.toFixed(1)}%` });
      }
    }
  } else {
    warnings.push('Solana Mainnet RPC audit temporarily unavailable; authority check skipped');
    checks.push({ id: 'rpc', label: 'Solana RPC Audit', status: 'WARN', detail: mintAudit.error || 'RPC degraded' });
  }

  if (totalLiquidityUsd < 15_000) {
    blockers.push(`Critical illiquidity: aggregate Solana pool TVL is $${totalLiquidityUsd.toLocaleString()} (< $15,000 floor)`);
    checks.push({ id: 'liq', label: 'Liquidity Floor', status: 'FAIL', detail: `$${Math.round(totalLiquidityUsd).toLocaleString()} (< $15k)` });
  } else if (totalLiquidityUsd < 75_000) {
    warnings.push(`Shallow pool depth ($${Math.round(totalLiquidityUsd).toLocaleString()} total TVL)`);
    checks.push({ id: 'liq', label: 'Liquidity Floor', status: 'WARN', detail: `$${Math.round(totalLiquidityUsd).toLocaleString()}` });
  } else {
    checks.push({ id: 'liq', label: 'Liquidity Floor', status: 'PASS', detail: `$${Math.round(totalLiquidityUsd).toLocaleString()} across ${uniqPools.length} pool(s)` });
  }

  if (routing.splitRoute.roundTripBps > params.maxSlippageBps * 2) {
    blockers.push(
      `Round-trip execution cost (${routing.splitRoute.roundTripBps} bps) exceeds 2x slippage ceiling (${params.maxSlippageBps} bps)`
    );
    checks.push({ id: 'slip', label: 'Round-Trip Slippage', status: 'FAIL', detail: `${routing.splitRoute.roundTripBps} bps vs ${params.maxSlippageBps} bps limit` });
  } else if (routing.splitRoute.roundTripBps > params.maxSlippageBps) {
    warnings.push(
      `Trade size breaches slippage guardrail (${routing.splitRoute.roundTripBps} bps > ${params.maxSlippageBps} bps limit); cap to $${maxSafeSizeUsd.toLocaleString()}`
    );
    checks.push({ id: 'slip', label: 'Round-Trip Slippage', status: 'WARN', detail: `${routing.splitRoute.roundTripBps} bps (> ${params.maxSlippageBps} bps)` });
  } else {
    checks.push({ id: 'slip', label: 'Round-Trip Slippage', status: 'PASS', detail: `${routing.splitRoute.roundTripBps} bps (within ${params.maxSlippageBps} bps)` });
  }

  if (expectedVarLossUsd > params.riskBudgetUsd) {
    warnings.push(
      `24h 95% VaR ($${expectedVarLossUsd.toFixed(0)}) exceeds risk budget ($${params.riskBudgetUsd})`
    );
    checks.push({ id: 'var', label: '24h 95% VaR Budget', status: 'WARN', detail: `$${expectedVarLossUsd.toFixed(0)} (> $${params.riskBudgetUsd})` });
  } else {
    checks.push({ id: 'var', label: '24h 95% VaR Budget', status: 'PASS', detail: `$${expectedVarLossUsd.toFixed(0)} <= $${params.riskBudgetUsd}` });
  }

  if (riskScore < 35) {
    blockers.push(`Composite Risk Score ${riskScore}/100 falls below minimum execution threshold (35/100)`);
  }

  let verdict: Verdict = 'ALLOW';
  if (blockers.length > 0) verdict = 'BLOCK';
  else if (params.tradeSizeUsd > maxSafeSizeUsd) verdict = 'CAP_SIZE';

  const curveSizes = [250, 500, 1000, 2500, 5000, 10000, 25000, 50000];
  const slippageCurve: CurvePoint[] = curveSizes.map((sz) => {
    const res = computeOptimalSplit(sz, uniqPools, solPriceUsd);
    return {
      sizeUsd: sz,
      singleBps: res.singlePool.roundTripBps,
      splitBps: res.splitRoute.roundTripBps,
      singlePct: res.singlePool.roundTripPct,
      splitPct: res.splitRoute.roundTripPct
    };
  });

  return {
    verdict,
    riskScore,
    scoreBreakdown: {
      liquidity: liquidityScore,
      onchain: onchainScore,
      volatility: volatilityScore,
      flowAndBasis: flowAndBasisScore
    },
    totalLiquidityUsd,
    totalVol24hUsd,
    volToLiqRatio,
    maxSafeSizeUsd,
    maxSlippageSizeUsd,
    maxVarSizeUsd,
    expectedVarLossUsd,
    routing,
    checks,
    blockers,
    warnings,
    slippageCurve
  };
}

/** Deterministic <= 180-byte SPL Memo payload anchored on Solana Devnet. */
export function buildAttestationMemo(p: {
  mint: string;
  symbol: string;
  side: 'LONG' | 'SHORT' | 'EXIT';
  verdict: Verdict;
  tradeSizeUsd: number;
  roundTripBps: number;
  var95Pct: number;
  riskScore: number;
  totalLiquidityUsd: number;
}): string {
  const sym = (p.symbol || 'TOKEN').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 10) || 'TOKEN';
  const mintShort = p.mint.slice(0, 8);
  const msg = `SlipGuard/v1|${sym}(${mintShort})|${p.side}|${p.verdict}|$${Math.round(p.tradeSizeUsd)}|rt=${Math.round(p.roundTripBps)}bps|var=${p.var95Pct.toFixed(1)}%|liq=$${Math.round(p.totalLiquidityUsd / 1000)}k|score=${p.riskScore}/100`;
  return msg.length <= 180 ? msg : msg.slice(0, 180);
}
