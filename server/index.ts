import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildAttestationMemo,
  evaluateGuardrails,
  type RiskParams
} from '../shared/risk-engine.js';
import {
  getApiTier,
  getSolanaPools,
  getSolPriceUsd,
  getTokenMarketBundle,
  getWalletPnlAudit
} from './coingecko.js';
import {
  buildGuardedMemoTransaction,
  getDevnetBalanceSol,
  getJupiterQuoteCheck,
  inspectSolanaMint,
  requestDevnetAirdropSol,
  sendSignedDevnetTransaction
} from './solana.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Spec-compliant Solana Actions / Blinks headers
const ACTIONS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Content-Encoding, Accept-Encoding',
  'X-Action-Version': '2.1.3',
  'X-Blockchain-Ids': 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'
};

function parseRiskParams(q: Record<string, any>): RiskParams {
  const tradeSizeUsd = Math.max(50, Math.min(250_000, Number(q.sizeUsd) || 1000));
  const maxSlippageBps = Math.max(10, Math.min(2000, Number(q.maxSlippageBps) || 150));
  const riskBudgetUsd = Math.max(10, Math.min(50_000, Number(q.riskBudgetUsd) || 150));
  return { tradeSizeUsd, maxSlippageBps, riskBudgetUsd };
}

app.get('/api/health', async (_req, res) => {
  const sol = await getSolPriceUsd().catch(() => ({ priceUsd: 165, change24hPct: null, source: 'Fallback' }));
  res.json({
    ok: true,
    service: 'SlipGuard',
    apiTier: getApiTier(),
    solPriceUsd: sol.priceUsd,
    solChange24hPct: sol.change24hPct,
    solSource: sol.source,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/pools', async (req, res) => {
  try {
    const rawTab = String(req.query.tab || '');
    const tab = rawTab === 'new' ? 'new' : rawTab === 'megafilter' ? 'megafilter' : rawTab === 'search' ? 'search' : 'trending';
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const pools = await getSolanaPools(tab, q);
    res.json({ apiTier: getApiTier(), tab, count: pools.length, pools });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Failed to load CoinGecko/GeckoTerminal pools' });
  }
});

app.get('/api/analyze/:mint', async (req, res) => {
  try {
    const mint = String(req.params.mint || '').trim();
    if (!mint || mint.length < 32) {
      res.status(400).json({ error: 'Invalid Solana mint address' });
      return;
    }
    const preferredPool = typeof req.query.pool === 'string' ? req.query.pool : undefined;
    const params = parseRiskParams(req.query);

    const [bundle, mintAudit, sol, jupiterQuote] = await Promise.all([
      getTokenMarketBundle(mint, preferredPool),
      inspectSolanaMint(mint),
      getSolPriceUsd(),
      getJupiterQuoteCheck(mint, params.tradeSizeUsd)
    ]);

    if (bundle.topHolders.length > 0) {
      if (mintAudit.top1HolderPct == null) {
        mintAudit.top1HolderPct = Math.round(bundle.topHolders[0].percentage * 10) / 10;
      }
      if (mintAudit.top10HolderPct == null) {
        const sum10 = bundle.topHolders.slice(0, 10).reduce((s, h) => s + h.percentage, 0);
        mintAudit.top10HolderPct = Math.min(100, Math.round(sum10 * 10) / 10);
      }
    } else if (mintAudit.top10HolderPct == null && bundle.tokenInfo?.topHoldersFromApi?.length) {
      const top10Entry = bundle.tokenInfo.topHoldersFromApi.find((h) => h.label === 'top_10');
      if (top10Entry && Number.isFinite(top10Entry.percentage)) {
        mintAudit.top10HolderPct = Math.round(top10Entry.percentage! * 10) / 10;
      }
    }

    const evaluation = evaluateGuardrails({
      pools: bundle.pools,
      ohlcv: bundle.ohlcvMetrics,
      tradeFlow: bundle.tradeFlow,
      mintAudit,
      gtScore: bundle.tokenInfo?.gtScore ?? null,
      cexBasisPct: bundle.cexBasisPct,
      solPriceUsd: sol.priceUsd,
      params
    });

    res.json({
      mint,
      apiTier: getApiTier(),
      solPriceUsd: sol.priceUsd,
      params,
      primaryPool: bundle.primaryPool,
      pools: bundle.pools.slice(0, 6),
      tokenInfo: bundle.tokenInfo,
      mintAudit,
      ohlcvMetrics: bundle.ohlcvMetrics,
      candles: bundle.candles,
      tradeFlow: bundle.tradeFlow,
      recentTrades: bundle.trades.slice(0, 12),
      cexSpotUsd: bundle.cexSpotUsd,
      cexBasisPct: bundle.cexBasisPct,
      topHolders: bundle.topHolders,
      topTraders: bundle.topTraders,
      jupiterQuote,
      evaluation
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Analysis failed' });
  }
});

app.get('/api/jupiter-quote', async (req, res) => {
  try {
    const mint = String(req.query.mint || '').trim();
    if (!mint || mint.length < 32) {
      res.status(400).json({ error: 'Invalid Solana mint address' });
      return;
    }
    const sizeUsd = Math.max(50, Math.min(250_000, Number(req.query.sizeUsd) || 1000));
    const jupiterQuote = await getJupiterQuoteCheck(mint, sizeUsd);
    res.json({ mint, sizeUsd, jupiterQuote });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Jupiter quote lookup failed' });
  }
});

app.get('/api/wallet-pnl/:address', async (req, res) => {
  try {
    const address = String(req.params.address || '').trim();
    if (!address || address.length < 32) {
      res.status(400).json({ error: 'Invalid Solana wallet address' });
      return;
    }
    const audit = await getWalletPnlAudit(address);
    res.json(audit);
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Wallet PnL lookup failed' });
  }
});

app.get('/api/solana/balance/:pubkey', async (req, res) => {
  try {
    const balanceSol = await getDevnetBalanceSol(req.params.pubkey);
    res.json({ pubkey: req.params.pubkey, network: 'devnet', balanceSol });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Failed to read Devnet balance' });
  }
});

app.post('/api/solana/airdrop', async (req, res) => {
  try {
    const pubkey = String(req.body?.pubkey || '').trim();
    if (!pubkey) {
      res.status(400).json({ error: 'Missing pubkey' });
      return;
    }
    const out = await requestDevnetAirdropSol(pubkey);
    res.json({ ...out, network: 'devnet' });
  } catch (err: any) {
    res.status(429).json({
      error: 'Devnet faucet rate-limited this IP/wallet. Use the Solana Web Faucet (faucet.solana.com) for this pubkey or retry in 30s.',
      detail: err?.message
    });
  }
});

app.post('/api/solana/build-tx', async (req, res) => {
  try {
    const { pubkey, memo } = req.body || {};
    if (!pubkey || !memo) {
      res.status(400).json({ error: 'Missing pubkey or memo' });
      return;
    }
    const built = await buildGuardedMemoTransaction(String(pubkey), String(memo));
    res.json(built);
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Failed to build transaction' });
  }
});

app.post('/api/solana/send-tx', async (req, res) => {
  try {
    const { signedBase64 } = req.body || {};
    if (!signedBase64) {
      res.status(400).json({ error: 'Missing signedBase64' });
      return;
    }
    const sent = await sendSignedDevnetTransaction(String(signedBase64));
    res.json(sent);
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Failed to broadcast signed Devnet tx' });
  }
});

// Solana Actions / Blinks Discovery & Endpoint
app.options(['/actions.json', '/api/actions/*'], (_req, res) => {
  res.set(ACTIONS_HEADERS).status(204).end();
});

app.get('/actions.json', (_req, res) => {
  res.set(ACTIONS_HEADERS).json({
    rules: [
      { pathPattern: '/api/actions/*', apiPath: '/api/actions/*' },
      { pathPattern: '/guard/*', apiPath: '/api/actions/guard' }
    ]
  });
});

app.get('/api/actions/guard', async (req, res) => {
  try {
    const mint = String(req.query.mint || 'So11111111111111111111111111111111111111112').trim();
    const params = parseRiskParams(req.query);
    const [bundle, mintAudit, sol] = await Promise.all([
      getTokenMarketBundle(mint),
      inspectSolanaMint(mint),
      getSolPriceUsd()
    ]);
    const ev = evaluateGuardrails({
      pools: bundle.pools,
      ohlcv: bundle.ohlcvMetrics,
      tradeFlow: bundle.tradeFlow,
      mintAudit,
      gtScore: bundle.tokenInfo?.gtScore ?? null,
      cexBasisPct: bundle.cexBasisPct,
      solPriceUsd: sol.priceUsd,
      params
    });
    const sym = bundle.tokenInfo?.symbol || bundle.primaryPool?.baseSymbol || mint.slice(0, 6);
    const baseHref = `/api/actions/guard?mint=${encodeURIComponent(mint)}`;

    res.set(ACTIONS_HEADERS).json({
      type: 'action',
      icon: bundle.tokenInfo?.imageUrl || 'https://www.geckoterminal.com/favicon.ico',
      title: `SlipGuard Audit: ${sym} — ${ev.verdict} (${ev.riskScore}/100)`,
      description: `TVL $${Math.round(ev.totalLiquidityUsd).toLocaleString()} | Split RT ${ev.routing.splitRoute.roundTripBps} bps | 24h 95% VaR ${bundle.ohlcvMetrics.var95Pct}% ($${ev.expectedVarLossUsd}) | Safe Cap $${ev.maxSafeSizeUsd.toLocaleString()}. On-chain data by GeckoTerminal & Solana RPC.`,
      label: ev.verdict === 'BLOCK' ? 'Blocked by Risk Guardrail' : `Attest $${params.tradeSizeUsd} Guardrail`,
      disabled: ev.verdict === 'BLOCK',
      links: {
        actions: [
          { label: 'Attest $500 LONG (Devnet)', href: `${baseHref}&sizeUsd=500&side=LONG` },
          { label: `Attest Safe Cap ($${Math.max(50, ev.maxSafeSizeUsd)})`, href: `${baseHref}&sizeUsd=${Math.max(50, ev.maxSafeSizeUsd)}&side=LONG` },
          {
            label: 'Custom Size Audit',
            href: `${baseHref}&sizeUsd={sizeUsd}&side=LONG`,
            parameters: [{ name: 'sizeUsd', label: 'Trade size in USD', required: true }]
          }
        ]
      }
    });
  } catch (err: any) {
    res.set(ACTIONS_HEADERS).status(400).json({ error: err?.message || 'Action metadata failed' });
  }
});

app.post('/api/actions/guard', async (req, res) => {
  try {
    const account = String(req.body?.account || '').trim();
    if (!account) {
      res.set(ACTIONS_HEADERS).status(400).json({ error: 'Missing wallet account in Solana Action payload' });
      return;
    }
    const mint = String(req.query.mint || '').trim();
    const side = req.query.side === 'SHORT' ? 'SHORT' : 'LONG';
    const params = parseRiskParams(req.query);
    const [bundle, mintAudit, sol] = await Promise.all([
      getTokenMarketBundle(mint),
      inspectSolanaMint(mint),
      getSolPriceUsd()
    ]);
    const ev = evaluateGuardrails({
      pools: bundle.pools,
      ohlcv: bundle.ohlcvMetrics,
      tradeFlow: bundle.tradeFlow,
      mintAudit,
      gtScore: bundle.tokenInfo?.gtScore ?? null,
      cexBasisPct: bundle.cexBasisPct,
      solPriceUsd: sol.priceUsd,
      params
    });

    const sym = bundle.tokenInfo?.symbol || bundle.primaryPool?.baseSymbol || 'TOKEN';
    const memo = buildAttestationMemo({
      mint,
      symbol: sym,
      side,
      verdict: ev.verdict,
      tradeSizeUsd: params.tradeSizeUsd,
      roundTripBps: ev.routing.splitRoute.roundTripBps,
      var95Pct: bundle.ohlcvMetrics.var95Pct,
      riskScore: ev.riskScore,
      totalLiquidityUsd: ev.totalLiquidityUsd
    });
    const built = await buildGuardedMemoTransaction(account, memo);
    res.set(ACTIONS_HEADERS).json({
      transaction: built.transactionBase64,
      message: `${sym}: ${ev.verdict} (${ev.riskScore}/100) — Memo: ${memo}`
    });
  } catch (err: any) {
    res.set(ACTIONS_HEADERS).status(400).json({ error: err?.message || 'Action tx build failed' });
  }
});

// Serve built production UI when dist/ exists
const distDir = path.resolve(__dirname, '../dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/actions.json') return next();
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

const port = Number(process.env.PORT) || (process.env.npm_lifecycle_event === 'dev' ? 3001 : 3000);
app.listen(port, () => {
  console.log(`SlipGuard API & server listening on http://localhost:${port} (tier: ${getApiTier()})`);
});
