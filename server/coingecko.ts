import type { OhlcvCandle, PoolSnapshot, TradeTick } from '../shared/risk-engine.js';
import { computeOhlcvMetrics, computeTradeFlowMetrics } from '../shared/risk-engine.js';

export type ApiTier = 'pro' | 'demo' | 'public';

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

const cache = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();
const knownPoolsByMint = new Map<string, PoolSnapshot[]>();
let publicQueue: Promise<void> = Promise.resolve();
let lastPublicReqMs = 0;

function getTierConfig(): { tier: ApiTier; cgBase: string; cgHeaders: Record<string, string>; onchainBase: string; onchainHeaders: Record<string, string> } {
  const proKey = process.env.COINGECKO_PRO_API_KEY?.trim();
  const demoKey = process.env.COINGECKO_DEMO_API_KEY?.trim();

  if (proKey) {
    const h = { 'x-cg-pro-api-key': proKey, Accept: 'application/json', 'User-Agent': 'SlipGuard/1.0' };
    return {
      tier: 'pro',
      cgBase: 'https://pro-api.coingecko.com/api/v3',
      cgHeaders: h,
      onchainBase: 'https://pro-api.coingecko.com/api/v3/onchain',
      onchainHeaders: h
    };
  }
  if (demoKey) {
    return {
      tier: 'demo',
      cgBase: 'https://api.coingecko.com/api/v3',
      cgHeaders: { 'x-cg-demo-api-key': demoKey, Accept: 'application/json', 'User-Agent': 'SlipGuard/1.0' },
      onchainBase: 'https://api.geckoterminal.com/api/v2',
      onchainHeaders: { Accept: 'application/json', 'User-Agent': 'SlipGuard/1.0' }
    };
  }
  return {
    tier: 'public',
    cgBase: 'https://api.coingecko.com/api/v3',
    cgHeaders: { Accept: 'application/json', 'User-Agent': 'SlipGuard/1.0' },
    onchainBase: 'https://api.geckoterminal.com/api/v2',
    onchainHeaders: { Accept: 'application/json', 'User-Agent': 'SlipGuard/1.0' }
  };
}

export function getApiTier(): ApiTier {
  return getTierConfig().tier;
}

async function cachedFetchJson<T>(
  key: string,
  ttlMs: number,
  url: string,
  headers: Record<string, string>,
  isPublicTier = false
): Promise<T> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) {
    return hit.value as T;
  }
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;

  const p = (async () => {
    const doFetch = async () => {
      if (isPublicTier) {
        // Space public tier requests cleanly (~350ms apart) to avoid GeckoTerminal 30 req/min 429 bursts
        const prev = publicQueue;
        let release!: () => void;
        publicQueue = new Promise<void>((res) => {
          release = res;
        });
        await prev;
        try {
          const wait = Math.max(0, 380 - (Date.now() - lastPublicReqMs));
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          lastPublicReqMs = Date.now();
        } finally {
          release();
        }
      }
      return fetch(url, { headers, signal: AbortSignal.timeout(12_000) });
    };

    let res = await doFetch();
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 1500));
      res = await doFetch();
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}: ${txt.slice(0, 120)}`);
    }
    const json = (await res.json()) as T;
    cache.set(key, { expiresAt: Date.now() + ttlMs, value: json });
    return json;
  })().finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, p);
  return p;
}

interface JsonApiRecord {
  id: string;
  type: string;
  attributes?: Record<string, any>;
  relationships?: Record<string, { data?: { id: string; type: string } | Array<{ id: string; type: string }> }>;
}

interface JsonApiListResponse {
  data?: JsonApiRecord[];
  included?: JsonApiRecord[];
}

function cleanMintId(rawId: string | undefined): string {
  if (!rawId) return '';
  return rawId.replace(/^solana_/, '').trim();
}

function buildIncludedMap(included: JsonApiRecord[] = []): Map<string, JsonApiRecord> {
  const m = new Map<string, JsonApiRecord>();
  for (const item of included) {
    m.set(`${item.type}:${item.id}`, item);
  }
  return m;
}

function normalizePool(rec: JsonApiRecord, incMap: Map<string, JsonApiRecord>): PoolSnapshot {
  const a = rec.attributes || {};
  const rel = rec.relationships || {};
  const baseRef = (rel.base_token?.data && !Array.isArray(rel.base_token.data)) ? rel.base_token.data : undefined;
  const quoteRef = (rel.quote_token?.data && !Array.isArray(rel.quote_token.data)) ? rel.quote_token.data : undefined;
  const dexRef = (rel.dex?.data && !Array.isArray(rel.dex.data)) ? rel.dex.data : undefined;

  const baseObj = baseRef ? incMap.get(`${baseRef.type}:${baseRef.id}`) : undefined;
  const quoteObj = quoteRef ? incMap.get(`${quoteRef.type}:${quoteRef.id}`) : undefined;
  const dexObj = dexRef ? incMap.get(`${dexRef.type}:${dexRef.id}`) : undefined;

  const nameParts = String(a.name || 'TOKEN / SOL').split('/').map((s) => s.trim());
  const baseSymbol = baseObj?.attributes?.symbol || nameParts[0] || 'TOKEN';
  const quoteSymbol = quoteObj?.attributes?.symbol || nameParts[1] || 'SOL';
  const baseMint = cleanMintId(baseObj?.attributes?.address || baseRef?.id);
  const address = cleanMintId(a.address || rec.id);
  const dexId = cleanMintId(dexObj?.id || dexRef?.id || dexObj?.attributes?.name || 'solana-dex');

  const tx24 = a.transactions?.h24 || {};
  const feeMatch = String(a.name || '').match(/(\d+(?:\.\d+)?)%/);
  const inferredFeeBps = feeMatch ? Math.round(parseFloat(feeMatch[1]) * 100) : undefined;

  return {
    address,
    name: String(a.name || `${baseSymbol} / ${quoteSymbol}`),
    dexId,
    baseMint,
    baseSymbol: String(baseSymbol),
    baseName: String(baseObj?.attributes?.name || baseSymbol),
    quoteSymbol: String(quoteSymbol),
    priceUsd: Number(a.base_token_price_usd) || 0,
    fdvUsd: a.fdv_usd != null ? Number(a.fdv_usd) : null,
    marketCapUsd: a.market_cap_usd != null ? Number(a.market_cap_usd) : null,
    reserveUsd: Number(a.reserve_in_usd) || 0,
    vol24hUsd: Number(a.volume_usd?.h24) || 0,
    priceChange24hPct: a.price_change_percentage?.h24 != null ? Number(a.price_change_percentage.h24) : null,
    buys24h: Number(tx24.buys) || 0,
    sells24h: Number(tx24.sells) || 0,
    poolCreatedAt: a.pool_created_at || null,
    feeBps: inferredFeeBps
  };
}

/** Live SOL/USD reference price via CoinGecko Simple Price (with SOL/USDC pool fallback). */
export async function getSolPriceUsd(): Promise<{ priceUsd: number; change24hPct: number | null; source: string }> {
  const cfg = getTierConfig();
  try {
    const data = await cachedFetchJson<Record<string, { usd?: number; usd_24h_change?: number }>>(
      `sol_price_${cfg.tier}`,
      90_000,
      `${cfg.cgBase}/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true`,
      cfg.cgHeaders
    );
    if (data?.solana?.usd && data.solana.usd > 0) {
      return {
        priceUsd: data.solana.usd,
        change24hPct: data.solana.usd_24h_change ?? null,
        source: cfg.tier === 'pro' ? 'CoinGecko Pro' : 'CoinGecko API'
      };
    }
  } catch {
    // Fall back silently to GeckoTerminal SOL-USDC pool
  }

  try {
    const poolRes = await cachedFetchJson<{ data?: JsonApiRecord }>(
      'sol_usdc_pool',
      90_000,
      `${cfg.onchainBase}/networks/solana/pools/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE`,
      cfg.onchainHeaders
    );
    const p = Number(poolRes?.data?.attributes?.base_token_price_usd);
    if (p > 0) {
      return {
        priceUsd: p,
        change24hPct: poolRes?.data?.attributes?.price_change_percentage?.h24 != null
          ? Number(poolRes.data.attributes.price_change_percentage.h24)
          : null,
        source: 'GeckoTerminal Pool'
      };
    }
  } catch {
    // Fallback static estimate if both APIs fail transiently
  }
  return { priceUsd: 165, change24hPct: null, source: 'Fallback' };
}

/** Fetch trending, newly launched, megafilter liquid, or searched Solana DEX pools via CoinGecko / GeckoTerminal. */
export async function getSolanaPools(tab: 'trending' | 'new' | 'megafilter' | 'search', query?: string): Promise<PoolSnapshot[]> {
  const cfg = getTierConfig();
  const inc = 'include=base_token,quote_token,dex';
  let url = `${cfg.onchainBase}/networks/solana/trending_pools?${inc}&page=1`;
  let cacheKey = `pools_trending_${cfg.tier}`;

  if (tab === 'new') {
    url = `${cfg.onchainBase}/networks/solana/new_pools?${inc}&page=1`;
    cacheKey = `pools_new_${cfg.tier}`;
  } else if (tab === 'megafilter') {
    if (cfg.tier === 'pro') {
      url = `${cfg.onchainBase}/pools/megafilter?networks=solana&reserve_in_usd_min=100000&h24_volume_usd_min=50000&sort=h24_tx_count_desc&page=1&${inc}`;
      cacheKey = `pools_megafilter_pro`;
    } else {
      cacheKey = `pools_megafilter_public_fallback`;
    }
  } else if (tab === 'search' && query && query.trim()) {
    const q = encodeURIComponent(query.trim());
    url = `${cfg.onchainBase}/search/pools?query=${q}&network=solana&${inc}&page=1`;
    cacheKey = `pools_search_${cfg.tier}_${q.toLowerCase()}`;
  }

  const ttl = cfg.tier === 'public' ? 180_000 : 45_000;
  const raw = await cachedFetchJson<JsonApiListResponse>(cacheKey, ttl, url, cfg.onchainHeaders, cfg.tier === 'public');
  const incMap = buildIncludedMap(raw.included || []);
  const pools = (raw.data || [])
    .map((r) => normalizePool(r, incMap))
    .filter((p) => p.baseMint && p.address && !/[^\x20-\x7E]/.test(p.baseSymbol))
    .filter((p) => (tab === 'megafilter' && cfg.tier !== 'pro' ? p.reserveUsd >= 100_000 : true));

  // Cache every discovered pool by baseMint so single-mint audit always has fallback depth data
  for (const p of pools) {
    const prevList = knownPoolsByMint.get(p.baseMint) || [];
    if (!prevList.some((x) => x.address === p.address)) {
      knownPoolsByMint.set(p.baseMint, [...prevList, p].sort((a, b) => b.reserveUsd - a.reserveUsd));
    }
  }

  // Deduplicate by baseMint keeping the deepest liquidity pool for the scanner list
  if (tab !== 'search') {
    const byMint = new Map<string, PoolSnapshot>();
    for (const p of pools) {
      const prev = byMint.get(p.baseMint);
      if (!prev || p.reserveUsd > prev.reserveUsd) byMint.set(p.baseMint, p);
    }
    return Array.from(byMint.values());
  }
  return pools;
}

export interface TokenInfoSummary {
  mint: string;
  symbol: string;
  name: string;
  imageUrl: string | null;
  gtScore: number | null;
  coingeckoCoinId: string | null;
  websites: string[];
  topHoldersFromApi: Array<{ label?: string; percentage?: number }> | null;
}

export interface TopHolderEntry {
  rank: number;
  address: string;
  label: string | null;
  percentage: number;
  valueUsd: number | null;
}

export interface TopTraderEntry {
  address: string;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number | null;
  totalBuyUsd: number;
  totalSellUsd: number;
  totalBuyCount: number;
  totalSellCount: number;
  explorerUrl: string;
}

export interface TokenMarketBundle {
  pools: PoolSnapshot[];
  primaryPool: PoolSnapshot | null;
  tokenInfo: TokenInfoSummary | null;
  candles: OhlcvCandle[];
  ohlcvMetrics: ReturnType<typeof computeOhlcvMetrics>;
  trades: TradeTick[];
  tradeFlow: ReturnType<typeof computeTradeFlowMetrics>;
  cexSpotUsd: number | null;
  cexBasisPct: number | null;
  topHolders: TopHolderEntry[];
  topTraders: TopTraderEntry[];
}

/**
 * Fetches all CoinGecko / GeckoTerminal data required to evaluate a Solana mint:
 * all top pools (for multi-pool split routing), token info/GT score, 72h OHLCV,
 * live recent swaps, and optional CoinGecko spot basis.
 */
export async function getTokenMarketBundle(mint: string, preferredPoolAddress?: string): Promise<TokenMarketBundle> {
  const cfg = getTierConfig();
  const isPub = cfg.tier === 'public';
  const cleanMint = cleanMintId(mint);

  // 1. All pools for this Solana mint (for optimal split routing across Raydium/Orca/Meteora)
  const poolsRes = await cachedFetchJson<JsonApiListResponse>(
    `token_pools_${cfg.tier}_${cleanMint}`,
    isPub ? 180_000 : 45_000,
    `${cfg.onchainBase}/networks/solana/tokens/${cleanMint}/pools?include=base_token,quote_token,dex&page=1`,
    cfg.onchainHeaders,
    isPub
  ).catch(() => ({ data: [], included: [] }) as JsonApiListResponse);

  const incMap = buildIncludedMap(poolsRes.included || []);
  let pools = (poolsRes.data || []).map((r) => normalizePool(r, incMap)).filter((p) => p.reserveUsd > 0);
  if (!pools.length && knownPoolsByMint.has(cleanMint)) {
    pools = (knownPoolsByMint.get(cleanMint) || []).filter((p) => p.reserveUsd > 0);
  }
  pools.sort((a, b) => b.reserveUsd - a.reserveUsd);

  if (!pools.length && preferredPoolAddress) {
    const single = await cachedFetchJson<{ data?: JsonApiRecord; included?: JsonApiRecord[] }>(
      `single_pool_${cfg.tier}_${preferredPoolAddress}`,
      isPub ? 180_000 : 45_000,
      `${cfg.onchainBase}/networks/solana/pools/${preferredPoolAddress}?include=base_token,quote_token,dex`,
      cfg.onchainHeaders,
      isPub
    ).catch(() => ({ data: undefined, included: [] }));
    if (single.data) {
      pools = [normalizePool(single.data, buildIncludedMap(single.included || []))];
    }
  }

  const primaryPool =
    (preferredPoolAddress && pools.find((p) => p.address === preferredPoolAddress)) || pools[0] || null;
  const ohlcvPoolAddr = primaryPool?.address || preferredPoolAddress;

  // 2. Fetch token info + 72h hourly OHLCV + recent trades + CoinGecko spot price + Pro holders/traders
  const [infoRaw, ohlcvRaw, tradesRaw, cgSpotRaw, holdersRaw, tradersRaw] = await Promise.all([
    cachedFetchJson<{ data?: JsonApiRecord }>(
      `token_info_${cfg.tier}_${cleanMint}`,
      isPub ? 240_000 : 120_000,
      `${cfg.onchainBase}/networks/solana/tokens/${cleanMint}/info`,
      cfg.onchainHeaders,
      isPub
    ).catch(() => null),
    ohlcvPoolAddr
      ? cachedFetchJson<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(
          `ohlcv_${cfg.tier}_${ohlcvPoolAddr}`,
          isPub ? 180_000 : 60_000,
          `${cfg.onchainBase}/networks/solana/pools/${ohlcvPoolAddr}/ohlcv/hour?aggregate=1&limit=72&currency=usd`,
          cfg.onchainHeaders,
          isPub
        ).catch(() => null)
      : Promise.resolve(null),
    ohlcvPoolAddr
      ? cachedFetchJson<{ data?: JsonApiRecord[] }>(
          `trades_${cfg.tier}_${ohlcvPoolAddr}`,
          isPub ? 90_000 : 30_000,
          `${cfg.onchainBase}/networks/solana/pools/${ohlcvPoolAddr}/trades?trade_volume_in_usd_greater_than=10`,
          cfg.onchainHeaders,
          isPub
        ).catch(() => null)
      : Promise.resolve(null),
    cachedFetchJson<Record<string, { usd?: number }>>(
      `cg_spot_${cfg.tier}_${cleanMint}`,
      120_000,
      `${cfg.cgBase}/simple/token_price/solana?contract_addresses=${cleanMint}&vs_currencies=usd`,
      cfg.cgHeaders,
      false
    ).catch(() => null),
    cfg.tier === 'pro'
      ? cachedFetchJson<{ data?: { attributes?: { holders?: any[] } } }>(
          `top_holders_pro_${cleanMint}`,
          120_000,
          `${cfg.onchainBase}/networks/solana/tokens/${cleanMint}/top_holders?holders=10`,
          cfg.onchainHeaders,
          false
        ).catch(() => null)
      : Promise.resolve(null),
    cfg.tier === 'pro'
      ? cachedFetchJson<{ data?: { attributes?: { traders?: any[] } } }>(
          `top_traders_pro_${cleanMint}`,
          120_000,
          `${cfg.onchainBase}/networks/solana/tokens/${cleanMint}/top_traders?traders=5`,
          cfg.onchainHeaders,
          false
        ).catch(() => null)
      : Promise.resolve(null)
  ]);

  const infoAttr = infoRaw?.data?.attributes;
  const tokenInfo: TokenInfoSummary | null = infoAttr
    ? {
        mint: cleanMint,
        symbol: infoAttr.symbol || primaryPool?.baseSymbol || 'TOKEN',
        name: infoAttr.name || primaryPool?.baseName || cleanMint.slice(0, 8),
        imageUrl: infoAttr.image_url || null,
        gtScore: infoAttr.gt_score != null ? Number(infoAttr.gt_score) : null,
        coingeckoCoinId: infoAttr.coingecko_coin_id || null,
        websites: Array.isArray(infoAttr.websites) ? infoAttr.websites : [],
        topHoldersFromApi: infoAttr.holders?.distribution_percentage
          ? Object.entries(infoAttr.holders.distribution_percentage).map(([label, percentage]) => ({
              label,
              percentage: Number(percentage)
            }))
          : null
      }
    : null;

  const rawList = ohlcvRaw?.data?.attributes?.ohlcv_list || [];
  const candles: OhlcvCandle[] = rawList
    .map((row) => ({
      ts: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volumeUsd: Number(row[5])
    }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0)
    .sort((a, b) => a.ts - b.ts);

  const trades: TradeTick[] = (tradesRaw?.data || []).slice(0, 40).map((t) => {
    const a = t.attributes || {};
    return {
      ts: a.block_timestamp || '',
      kind: a.kind === 'sell' ? 'sell' : 'buy',
      volumeUsd: Number(a.volume_in_usd) || 0,
      priceUsd: Number(a.price_to_in_usd || a.price_from_in_usd) || 0,
      txHash: String(a.tx_hash || '')
    };
  });

  const cexSpotUsd = cgSpotRaw?.[cleanMint]?.usd ?? cgSpotRaw?.[cleanMint.toLowerCase()]?.usd ?? null;
  const dexUsd = primaryPool?.priceUsd || candles[candles.length - 1]?.close || 0;
  const cexBasisPct =
    cexSpotUsd && cexSpotUsd > 0 && dexUsd > 0
      ? Math.round(((dexUsd - cexSpotUsd) / cexSpotUsd) * 10000) / 100
      : null;

  const topHolders: TopHolderEntry[] = (holdersRaw?.data?.attributes?.holders || [])
    .slice(0, 10)
    .map((h: any, idx: number) => ({
      rank: Number(h.rank) || idx + 1,
      address: String(h.address || ''),
      label: h.label ? String(h.label) : null,
      percentage: Math.round((Number(h.percentage) || 0) * 100) / 100,
      valueUsd: h.value != null ? Math.round(Number(h.value) * 100) / 100 : null
    }));

  const topTraders: TopTraderEntry[] = (tradersRaw?.data?.attributes?.traders || [])
    .slice(0, 5)
    .map((t: any) => ({
      address: String(t.address || ''),
      realizedPnlUsd: Math.round((Number(t.realized_pnl_usd) || 0) * 100) / 100,
      unrealizedPnlUsd: t.unrealized_pnl_usd != null ? Math.round(Number(t.unrealized_pnl_usd) * 100) / 100 : null,
      totalBuyUsd: Math.round((Number(t.total_buy_usd) || 0) * 100) / 100,
      totalSellUsd: Math.round((Number(t.total_sell_usd) || 0) * 100) / 100,
      totalBuyCount: Number(t.total_buy_count) || 0,
      totalSellCount: Number(t.total_sell_count) || 0,
      explorerUrl: String(t.explorer_url || `https://solscan.io/account/${t.address}`)
    }));

  return {
    pools,
    primaryPool,
    tokenInfo,
    candles,
    ohlcvMetrics: computeOhlcvMetrics(candles),
    trades,
    tradeFlow: computeTradeFlowMetrics(trades),
    cexSpotUsd,
    cexBasisPct,
    topHolders,
    topTraders
  };
}

export interface WalletPnlTokenStat {
  address: string;
  name: string;
  symbol: string;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number | null;
}

export interface WalletPnlAudit {
  walletAddress: string;
  totalRealizedPnlUsd: number;
  totalUnrealizedPnlUsd: number;
  totalTokens: number;
  tokenStats: WalletPnlTokenStat[];
}

/** CoinGecko Analyst Pro endpoint: inspect historical Solana trading PnL for any wallet address. */
export async function getWalletPnlAudit(walletAddress: string): Promise<WalletPnlAudit> {
  const cfg = getTierConfig();
  if (cfg.tier !== 'pro') {
    throw new Error('Wallet PnL audit requires CoinGecko Analyst/Pro API key (COINGECKO_PRO_API_KEY)');
  }
  const cleanAddr = walletAddress.trim();
  const raw = await cachedFetchJson<{ data?: { attributes?: any } }>(
    `wallet_pnl_pro_${cleanAddr}`,
    120_000,
    `${cfg.onchainBase}/wallets/${encodeURIComponent(cleanAddr)}/pnl?networks=solana`,
    cfg.onchainHeaders,
    false
  );
  const a = raw?.data?.attributes || {};
  const stats = Array.isArray(a.token_stats) ? a.token_stats : [];

  return {
    walletAddress: cleanAddr,
    totalRealizedPnlUsd: Math.round((Number(a.total_realized_pnl_usd) || 0) * 100) / 100,
    totalUnrealizedPnlUsd: Math.round((Number(a.total_unrealized_pnl_usd) || 0) * 100) / 100,
    totalTokens: Number(a.total_tokens) || stats.length,
    tokenStats: stats.slice(0, 8).map((t: any) => ({
      address: String(t.address || ''),
      name: String(t.name || t.symbol || 'Token'),
      symbol: String(t.symbol || t.name || 'TOKEN'),
      realizedPnlUsd: Math.round((Number(t.realized_pnl_usd) || 0) * 100) / 100,
      unrealizedPnlUsd: t.unrealized_pnl_usd != null ? Math.round(Number(t.unrealized_pnl_usd) * 100) / 100 : null
    }))
  };
}
