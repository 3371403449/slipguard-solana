import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  buildAttestationMemo,
  evaluateGuardrails,
  type GuardrailEvaluation,
  type OhlcvCandle,
  type OhlcvRiskMetrics,
  type OnchainMintAudit,
  type PoolSnapshot,
  type TradeFlowMetrics,
  type TradeTick
} from '@shared/risk-engine';
import { formatUsdPrice, OhlcvPriceChart, SlippageImpactChart } from './components/Charts';
import {
  connectInjectedWallet,
  getOrCreateBurnerKeypair,
  hasInjectedSolanaWallet,
  signTransactionBase64,
  type ActiveWallet
} from './lib/wallet';

interface AnalysisPayload {
  mint: string;
  apiTier: 'pro' | 'demo' | 'public';
  solPriceUsd: number;
  primaryPool: PoolSnapshot | null;
  pools: PoolSnapshot[];
  tokenInfo: {
    mint: string;
    symbol: string;
    name: string;
    imageUrl: string | null;
    gtScore: number | null;
    coingeckoCoinId: string | null;
    websites: string[];
  } | null;
  mintAudit: OnchainMintAudit;
  ohlcvMetrics: OhlcvRiskMetrics;
  candles: OhlcvCandle[];
  tradeFlow: TradeFlowMetrics;
  recentTrades: TradeTick[];
  cexSpotUsd: number | null;
  cexBasisPct: number | null;
  topHolders?: Array<{
    rank: number;
    address: string;
    label: string | null;
    percentage: number;
    valueUsd: number | null;
  }>;
  topTraders?: Array<{
    address: string;
    realizedPnlUsd: number;
    unrealizedPnlUsd: number | null;
    totalBuyUsd: number;
    totalSellUsd: number;
    totalBuyCount: number;
    totalSellCount: number;
    explorerUrl: string;
  }>;
  jupiterQuote?: {
    entryImpactBps: number;
    routes: string[];
    outAmount: string;
  } | null;
  evaluation: GuardrailEvaluation;
}

interface WalletPnlAudit {
  walletAddress: string;
  totalRealizedPnlUsd: number;
  totalUnrealizedPnlUsd: number;
  totalTokens: number;
  tokenStats: Array<{
    address: string;
    name: string;
    symbol: string;
    realizedPnlUsd: number;
    unrealizedPnlUsd: number | null;
  }>;
}

interface PaperPosition {
  id: string;
  mint: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  sizeUsd: number;
  entryPriceUsd: number;
  currentPriceUsd: number;
  entrySlippageBps: number;
  riskScore: number;
  verdictAtEntry: string;
  openTxSig: string | null;
  closeTxSig: string | null;
  status: 'OPEN' | 'CLOSED';
  openedAt: string;
  closedPnlUsd?: number;
}

const POSITIONS_STORAGE_KEY = 'slipguard_paper_positions_v1';

function fmtCompactUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return 'n/a';
  const sign = n < 0 ? '-' : '';
  const a = Math.abs(n);
  if (a >= 1e9) return sign + '$' + (a / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return sign + '$' + (a / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return sign + '$' + (a / 1e3).toFixed(1) + 'K';
  return sign + '$' + a.toFixed(0);
}

function fmtPctSigned(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return 'n/a';
  return (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
}

export default function App() {
  const [apiTier, setApiTier] = useState<'pro' | 'demo' | 'public'>('public');
  const [solPriceUsd, setSolPriceUsd] = useState<number>(165);
  const [solSource, setSolSource] = useState<string>('CoinGecko API');

  const [tab, setTab] = useState<'trending' | 'new' | 'megafilter'>('trending');
  const [searchInput, setSearchInput] = useState<string>('');
  const [minLiqFilter, setMinLiqFilter] = useState<number>(0);
  const [pools, setPools] = useState<PoolSnapshot[]>([]);
  const [poolsLoading, setPoolsLoading] = useState<boolean>(true);
  const [poolsError, setPoolsError] = useState<string | null>(null);

  const urlParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const [selectedMint, setSelectedMint] = useState<string>(() => urlParams.get('mint') || '');
  const [selectedPoolAddr, setSelectedPoolAddr] = useState<string>(() => urlParams.get('pool') || '');
  const [analysis, setAnalysis] = useState<AnalysisPayload | null>(null);
  const [analysisLoading, setAnalysisLoading] = useState<boolean>(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);

  // Interactive Risk Guardrail Parameters
  const [tradeSizeUsd, setTradeSizeUsd] = useState<number>(() => Number(urlParams.get('size')) || 1000);
  const [maxSlippageBps, setMaxSlippageBps] = useState<number>(150);
  const [riskBudgetUsd, setRiskBudgetUsd] = useState<number>(150);
  const [side, setSide] = useState<'LONG' | 'SHORT'>('LONG');
  const [overrideBlock, setOverrideBlock] = useState<boolean>(false);

  // Wallet & Solana Devnet Execution State
  const [wallet, setWallet] = useState<ActiveWallet>(() => ({
    mode: 'burner',
    pubkey: getOrCreateBurnerKeypair().publicKey.toBase58()
  }));
  const [balanceSol, setBalanceSol] = useState<number | null>(null);
  const [txBusy, setTxBusy] = useState<boolean>(false);
  const [txBanner, setTxBanner] = useState<{ kind: 'ok' | 'warn' | 'fail'; text: string; url?: string; linkLabel?: string } | null>(null);
  const [liveJupiterQuote, setLiveJupiterQuote] = useState<{ sizeUsd: number; quote: AnalysisPayload['jupiterQuote'] } | null>(null);
  const [jupLoading, setJupLoading] = useState<boolean>(false);
  const [copiedWallet, setCopiedWallet] = useState<boolean>(false);

  // Paper Trading Ledger persisted locally
  const [positions, setPositions] = useState<PaperPosition[]>(() => {
    try {
      const raw = localStorage.getItem(POSITIONS_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as PaperPosition[]) : [];
    } catch {
      return [];
    }
  });

  // Blink & Wallet PnL modals
  const [blinkModalJson, setBlinkModalJson] = useState<string | null>(null);
  const [walletModalOpen, setWalletModalOpen] = useState<boolean>(false);
  const [walletQueryInput, setWalletQueryInput] = useState<string>('BTRmtKFCu7QSVNHQJiHbn5xVurtPJv6zuDZZmQAYCivf');
  const [walletPnlData, setWalletPnlData] = useState<WalletPnlAudit | null>(null);
  const [walletPnlLoading, setWalletPnlLoading] = useState<boolean>(false);
  const [walletPnlError, setWalletPnlError] = useState<string | null>(null);

  const openWalletPnlAudit = useCallback(async (addr: string) => {
    const clean = addr.trim();
    if (!clean) return;
    setWalletQueryInput(clean);
    setWalletModalOpen(true);
    setWalletPnlLoading(true);
    setWalletPnlError(null);
    try {
      const r = await fetch(`/api/wallet-pnl/${encodeURIComponent(clean)}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Wallet PnL lookup failed');
      setWalletPnlData(j as WalletPnlAudit);
    } catch (err: any) {
      setWalletPnlData(null);
      setWalletPnlError(err?.message || 'Wallet PnL lookup failed');
    } finally {
      setWalletPnlLoading(false);
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(POSITIONS_STORAGE_KEY, JSON.stringify(positions));
    } catch {
      // Ignore storage errors
    }
  }, [positions]);

  const refreshBalance = useCallback(async (pk: string) => {
    try {
      const r = await fetch(`/api/solana/balance/${pk}`);
      if (r.ok) {
        const j = await r.json();
        setBalanceSol(j.balanceSol);
      }
    } catch {
      // Ignore transient RPC read error
    }
  }, []);

  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.json())
      .then((d) => {
        if (d.apiTier) setApiTier(d.apiTier);
        if (d.solPriceUsd) setSolPriceUsd(d.solPriceUsd);
        if (d.solSource) setSolSource(d.solSource);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshBalance(wallet.pubkey);
  }, [wallet.pubkey, refreshBalance]);

  useEffect(() => {
    const w = urlParams.get('wallet');
    if (w && !walletModalOpen && !walletPnlData && !walletPnlLoading) {
      openWalletPnlAudit(w);
    }
  }, [urlParams, walletModalOpen, walletPnlData, walletPnlLoading, openWalletPnlAudit]);

  useEffect(() => {
    if (urlParams.get('blink') === '1' && analysis && !blinkModalJson) {
      fetch(`/api/actions/guard?mint=${encodeURIComponent(analysis.mint)}&sizeUsd=${tradeSizeUsd}`)
        .then((r) => r.json())
        .then((j) => setBlinkModalJson(JSON.stringify(j, null, 2)))
        .catch(() => {});
    }
  }, [urlParams, analysis, tradeSizeUsd, blinkModalJson]);

  const loadPools = useCallback(
    async (mode: 'trending' | 'new' | 'megafilter' | 'search', query?: string) => {
      setPoolsLoading(true);
      setPoolsError(null);
      try {
        const qs = new URLSearchParams({ tab: mode });
        if (mode === 'search' && query) qs.set('q', query);
        const res = await fetch(`/api/pools?${qs.toString()}`);
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Failed to load pools');
        const list: PoolSnapshot[] = json.pools || [];
        setPools(list);
        if (list.length > 0 && !selectedMint) {
          setSelectedMint(list[0].baseMint);
          setSelectedPoolAddr(list[0].address);
        }
      } catch (err: any) {
        setPoolsError(err?.message || 'Pool feed failed');
      } finally {
        setPoolsLoading(false);
      }
    },
    [selectedMint]
  );

  useEffect(() => {
    if (!searchInput.trim()) {
      loadPools(tab);
    }
  }, [tab, loadPools, searchInput]);

  useEffect(() => {
    if (!selectedMint) return;
    let cancelled = false;
    setAnalysisLoading(true);
    setAnalysisError(null);
    setOverrideBlock(false);

    const qs = new URLSearchParams({
      sizeUsd: String(tradeSizeUsd),
      maxSlippageBps: String(maxSlippageBps),
      riskBudgetUsd: String(riskBudgetUsd)
    });
    if (selectedPoolAddr) qs.set('pool', selectedPoolAddr);

    fetch(`/api/analyze/${encodeURIComponent(selectedMint)}?${qs.toString()}`)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || 'Failed to analyze mint');
        return j as AnalysisPayload;
      })
      .then((data) => {
        if (cancelled) return;
        setAnalysis(data);
        setLiveJupiterQuote({ sizeUsd: tradeSizeUsd, quote: data.jupiterQuote ?? null });
        setJupLoading(false);
        if (data.solPriceUsd) setSolPriceUsd(data.solPriceUsd);
        // Live mark-to-market update for any open paper positions on this mint
        const livePx = data.primaryPool?.priceUsd || data.ohlcvMetrics.lastPrice;
        if (livePx > 0) {
          setPositions((prev) =>
            prev.map((pos) => (pos.status === 'OPEN' && pos.mint === data.mint ? { ...pos, currentPriceUsd: livePx } : pos))
          );
        }
      })
      .catch((err) => {
        if (!cancelled) setAnalysisError(err?.message || 'Analysis failed');
      })
      .finally(() => {
        if (!cancelled) setAnalysisLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // Only re-fetch market/RPC data when mint or pool changes; sliders recompute instantaneously locally
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedMint, selectedPoolAddr]);

  // Dynamically sync Jupiter aggregator quote when Proposed Trade Size changes
  useEffect(() => {
    const mint = analysis?.mint;
    if (!mint) return;
    if (liveJupiterQuote?.sizeUsd === tradeSizeUsd) return;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      setJupLoading(true);
      fetch(`/api/jupiter-quote?mint=${encodeURIComponent(mint)}&sizeUsd=${tradeSizeUsd}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (!cancelled && j) {
            setLiveJupiterQuote({ sizeUsd: tradeSizeUsd, quote: j.jupiterQuote ?? null });
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setJupLoading(false);
        });
    }, 450);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [analysis?.mint, tradeSizeUsd, liveJupiterQuote?.sizeUsd]);

  // Zero-drift shared client recomputation whenever sliders move
  const liveEval: GuardrailEvaluation | null = useMemo(() => {
    if (!analysis) return null;
    return evaluateGuardrails({
      pools: analysis.pools,
      ohlcv: analysis.ohlcvMetrics,
      tradeFlow: analysis.tradeFlow,
      mintAudit: analysis.mintAudit,
      gtScore: analysis.tokenInfo?.gtScore ?? null,
      cexBasisPct: analysis.cexBasisPct,
      solPriceUsd: analysis.solPriceUsd || solPriceUsd,
      params: { tradeSizeUsd, maxSlippageBps, riskBudgetUsd }
    });
  }, [analysis, tradeSizeUsd, maxSlippageBps, riskBudgetUsd, solPriceUsd]);

  const symbol = analysis?.tokenInfo?.symbol || analysis?.primaryPool?.baseSymbol || selectedMint.slice(0, 6) || 'TOKEN';
  const livePrice = analysis?.primaryPool?.priceUsd || analysis?.ohlcvMetrics.lastPrice || 0;

  const memoPreview = useMemo(() => {
    if (!analysis || !liveEval) return '';
    return buildAttestationMemo({
      mint: analysis.mint,
      symbol,
      side,
      verdict: liveEval.verdict,
      tradeSizeUsd,
      roundTripBps: liveEval.routing.splitRoute.roundTripBps,
      var95Pct: analysis.ohlcvMetrics.var95Pct,
      riskScore: liveEval.riskScore,
      totalLiquidityUsd: liveEval.totalLiquidityUsd
    });
  }, [analysis, liveEval, symbol, side, tradeSizeUsd]);

  const filteredPools = useMemo(
    () => pools.filter((p) => p.reserveUsd >= minLiqFilter),
    [pools, minLiqFilter]
  );

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchInput.trim();
    if (!q) {
      loadPools(tab);
      return;
    }
    // Direct Solana base58 mint inspection support
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(q)) {
      setSelectedPoolAddr('');
      setSelectedMint(q);
    } else {
      loadPools('search', q);
    }
  };

  const handleAirdrop = async () => {
    setTxBusy(true);
    setTxBanner(null);
    try {
      const res = await fetch('/api/solana/airdrop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pubkey: wallet.pubkey })
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Airdrop failed');
      setBalanceSol(json.balanceSol);
      setTxBanner({
        kind: 'ok',
        text: `Devnet airdrop confirmed (+0.5 SOL). Balance: ${json.balanceSol} SOL`,
        url: `https://explorer.solana.com/tx/${json.signature}?cluster=devnet`
      });
    } catch (err: any) {
      setTxBanner({
        kind: 'warn',
        text: err?.message || 'Devnet faucet throttled',
        url: 'https://faucet.solana.com/',
        linkLabel: 'Open Solana Web Faucet ->'
      });
    } finally {
      setTxBusy(false);
    }
  };

  const handleConnectPhantom = async () => {
    try {
      const pk = await connectInjectedWallet();
      setWallet({ mode: 'phantom', pubkey: pk });
      setTxBanner({ kind: 'ok', text: `Connected wallet ${pk.slice(0, 6)}...${pk.slice(-4)}` });
    } catch (err: any) {
      setTxBanner({ kind: 'warn', text: err?.message || 'Wallet connection canceled' });
    }
  };

  const handleSwitchBurner = () => {
    const pk = getOrCreateBurnerKeypair().publicKey.toBase58();
    setWallet({ mode: 'burner', pubkey: pk });
  };

  const executeDevnetMemo = async (memo: string): Promise<{ signature: string; explorerUrl: string } | null> => {
    const bRes = await fetch('/api/solana/build-tx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pubkey: wallet.pubkey, memo })
    });
    const bJson = await bRes.json();
    if (!bRes.ok) throw new Error(bJson.error || 'Failed to build Devnet tx');

    const signedBase64 = await signTransactionBase64(bJson.transactionBase64, wallet);
    const sRes = await fetch('/api/solana/send-tx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedBase64 })
    });
    const sJson = await sRes.json();
    if (!sRes.ok) throw new Error(sJson.error || 'Failed to broadcast Devnet tx');
    return sJson;
  };

  const handleExecuteTrade = async () => {
    if (!analysis || !liveEval || livePrice <= 0) return;
    if (liveEval.verdict === 'BLOCK' && !overrideBlock) return;

    setTxBusy(true);
    setTxBanner(null);

    let openTxSig: string | null = null;
    let explorerUrl: string | undefined;

    try {
      if ((balanceSol ?? 0) > 0.0001) {
        const sent = await executeDevnetMemo(memoPreview);
        openTxSig = sent?.signature || null;
        explorerUrl = sent?.explorerUrl;
        refreshBalance(wallet.pubkey);
      } else {
        setTxBanner({
          kind: 'warn',
          text: 'Recorded paper position locally (Devnet balance is 0 SOL — click "Airdrop 0.5 SOL" to anchor SPL Memo txs on-chain).'
        });
      }
    } catch (err: any) {
      setTxBanner({
        kind: 'warn',
        text: `Paper trade recorded locally; Devnet tx skipped (${err?.message || 'faucet/RPC'})`
      });
    }

    const pos: PaperPosition = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      mint: analysis.mint,
      symbol,
      side,
      sizeUsd: tradeSizeUsd,
      entryPriceUsd: livePrice,
      currentPriceUsd: livePrice,
      entrySlippageBps: liveEval.routing.splitRoute.roundTripBps,
      riskScore: liveEval.riskScore,
      verdictAtEntry: liveEval.verdict,
      openTxSig,
      closeTxSig: null,
      status: 'OPEN',
      openedAt: new Date().toISOString()
    };

    setPositions((prev) => [pos, ...prev]);
    if (openTxSig) {
      setTxBanner({
        kind: 'ok',
        text: `Guarded ${side} $${tradeSizeUsd} ${symbol} attested on Solana Devnet!`,
        url: explorerUrl
      });
    }
    setTxBusy(false);
  };

  const handleClosePosition = async (pos: PaperPosition) => {
    const grossMove =
      pos.side === 'LONG'
        ? (pos.currentPriceUsd - pos.entryPriceUsd) / Math.max(1e-12, pos.entryPriceUsd)
        : (pos.entryPriceUsd - pos.currentPriceUsd) / Math.max(1e-12, pos.entryPriceUsd);
    const slipFrac = pos.entrySlippageBps / 10000;
    const netUsd = Math.round((pos.sizeUsd * (grossMove - slipFrac)) * 100) / 100;

    let closeTxSig: string | null = null;
    if ((balanceSol ?? 0) > 0.0001) {
      setTxBusy(true);
      try {
        const closeMemo = buildAttestationMemo({
          mint: pos.mint,
          symbol: pos.symbol,
          side: 'EXIT',
          verdict: 'ALLOW',
          tradeSizeUsd: pos.sizeUsd,
          roundTripBps: pos.entrySlippageBps,
          var95Pct: 0,
          riskScore: pos.riskScore,
          totalLiquidityUsd: 0
        });
        const sent = await executeDevnetMemo(closeMemo);
        closeTxSig = sent?.signature || null;
        if (sent) {
          setTxBanner({ kind: 'ok', text: `Closed ${pos.symbol} paper trade (${netUsd >= 0 ? '+' : ''}$${netUsd.toFixed(2)}) on Devnet`, url: sent.explorerUrl });
        }
        refreshBalance(wallet.pubkey);
      } catch {
        // Record close locally if RPC fails
      } finally {
        setTxBusy(false);
      }
    }

    setPositions((prev) =>
      prev.map((p) => (p.id === pos.id ? { ...p, status: 'CLOSED', closedPnlUsd: netUsd, closeTxSig } : p))
    );
  };

  const handleOpenBlinkPreview = async () => {
    if (!analysis) return;
    try {
      const r = await fetch(`/api/actions/guard?mint=${encodeURIComponent(analysis.mint)}&sizeUsd=${tradeSizeUsd}`);
      const j = await r.json();
      setBlinkModalJson(JSON.stringify(j, null, 2));
    } catch (err: any) {
      setBlinkModalJson(JSON.stringify({ error: err?.message || 'Failed to fetch Solana Action' }, null, 2));
    }
  };

  const totalPnlUsd = useMemo(() => {
    return positions.reduce((sum, p) => {
      if (p.status === 'CLOSED') return sum + (p.closedPnlUsd ?? 0);
      const grossMove =
        p.side === 'LONG'
          ? (p.currentPriceUsd - p.entryPriceUsd) / Math.max(1e-12, p.entryPriceUsd)
          : (p.entryPriceUsd - p.currentPriceUsd) / Math.max(1e-12, p.entryPriceUsd);
      return sum + p.sizeUsd * (grossMove - p.entrySlippageBps / 10000);
    }, 0);
  }, [positions]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-row">
          <span className="brand-badge">
            <span className="pulse-dot" />
            SLIPGUARD
          </span>
          <span className="brand-sub">Solana Long-Tail Liquidity, Rug-Risk &amp; Execution Terminal</span>
        </div>

        <div className="topbar-right">
          <span className="pill num">
            SOL <b>${solPriceUsd.toFixed(2)}</b> <span style={{ color: 'var(--muted)' }}>({solSource})</span>
          </span>
          <span className="pill">
            Feed:{' '}
            <b style={{ color: 'var(--emerald)' }}>
              {apiTier === 'pro' ? 'CoinGecko Analyst Pro' : 'GeckoTerminal + CG API'}
            </b>
          </span>
          <span className="pill num">
            {wallet.mode === 'burner' ? 'Devnet Burner' : 'Wallet'}:{' '}
            <b>
              {wallet.pubkey.slice(0, 5)}..{wallet.pubkey.slice(-4)}
            </b>{' '}
            ({balanceSol != null ? `${balanceSol} SOL` : '...'})
            <button
              type="button"
              className="chip"
              style={{ marginLeft: 4, padding: '1px 6px' }}
              onClick={() => {
                navigator.clipboard?.writeText(wallet.pubkey);
                setCopiedWallet(true);
                window.setTimeout(() => setCopiedWallet(false), 1500);
              }}
            >
              {copiedWallet ? 'Copied!' : 'Copy'}
            </button>
          </span>
          <button type="button" className="btn" onClick={() => openWalletPnlAudit(walletQueryInput)}>
            Wallet PnL Audit
          </button>
          <button type="button" className="btn btn-primary" onClick={handleAirdrop} disabled={txBusy}>
            Airdrop 0.5 SOL
          </button>
          {wallet.mode === 'burner' && hasInjectedSolanaWallet() && (
            <button type="button" className="btn" onClick={handleConnectPhantom}>
              Connect Phantom
            </button>
          )}
          {wallet.mode === 'phantom' && (
            <button type="button" className="btn" onClick={handleSwitchBurner}>
              Use Devnet Burner
            </button>
          )}
        </div>
      </header>

      <main className="workspace">
        {/* Left Scanner */}
        <aside className="panel scanner-panel">
          <div className="panel-head">
            <h2 className="panel-title">Solana Pool Scanner</h2>
            <span className="num" style={{ fontSize: 11, color: 'var(--muted)' }}>
              {filteredPools.length} pools
            </span>
          </div>

          <div className="tabs">
            <button
              type="button"
              className={`tab-btn ${tab === 'trending' ? 'active' : ''}`}
              onClick={() => {
                setSearchInput('');
                setTab('trending');
              }}
            >
              Trending
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'new' ? 'active' : ''}`}
              onClick={() => {
                setSearchInput('');
                setTab('new');
              }}
            >
              New Pools
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'megafilter' ? 'active' : ''}`}
              onClick={() => {
                setSearchInput('');
                setTab('megafilter');
              }}
            >
              Liquid {apiTier === 'pro' ? 'Pro' : '100K+'}
            </button>
          </div>

          <form className="search-row" onSubmit={handleSearchSubmit}>
            <input
              type="search"
              className="search-input"
              placeholder="Symbol or Solana mint..."
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
            <button type="submit" className="btn">
              Go
            </button>
          </form>

          <div className="filter-chips">
            {[
              { label: 'All TVL', val: 0 },
              { label: '>= $50K', val: 50_000 },
              { label: '>= $250K', val: 250_000 }
            ].map((f) => (
              <button
                key={f.val}
                type="button"
                className={`chip ${minLiqFilter === f.val ? 'active' : ''}`}
                onClick={() => setMinLiqFilter(f.val)}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="filter-chips" style={{ alignItems: 'center', marginTop: 4 }}>
            <span style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Quick Audit:
            </span>
            <button
              type="button"
              className={`chip ${selectedMint === 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' ? 'active' : ''}`}
              onClick={() => {
                setSelectedPoolAddr('');
                setSelectedMint('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN');
                setTradeSizeUsd(1000);
              }}
            >
              Audit JUP (ALLOW)
            </button>
            <button
              type="button"
              className="chip"
              onClick={() => {
                setTradeSizeUsd(1000);
                if (tab === 'trending' && !searchInput.trim() && pools.length > 0) {
                  setSelectedMint(pools[0].baseMint);
                  setSelectedPoolAddr(pools[0].address);
                } else {
                  setSelectedPoolAddr('');
                  setSelectedMint('');
                  setSearchInput('');
                  setTab('trending');
                }
              }}
            >
              Trending #1
            </button>
          </div>

          <div className="pool-list">
            {poolsLoading && <div style={{ color: 'var(--muted)', padding: 12 }}>Loading live Solana pools...</div>}
            {poolsError && <div className="banner banner-fail">{poolsError}</div>}
            {!poolsLoading &&
              filteredPools.map((p) => (
                <div
                  key={p.address}
                  className={`pool-row ${selectedMint === p.baseMint ? 'selected' : ''}`}
                  onClick={() => {
                    setSelectedMint(p.baseMint);
                    setSelectedPoolAddr(p.address);
                  }}
                >
                  <div className="pool-row-top">
                    <div>
                      <span className="pool-sym">{p.baseSymbol}</span>{' '}
                      <span className="dex-tag">{p.dexId.replace(/-/g, ' ')}</span>
                    </div>
                    <div className="num" style={{ textAlign: 'right' }}>
                      <b>{formatUsdPrice(p.priceUsd)}</b>
                    </div>
                  </div>
                  <div className="pool-row-sub num">
                    <span>TVL {fmtCompactUsd(p.reserveUsd)}</span>
                    <span>24h Vol {fmtCompactUsd(p.vol24hUsd)}</span>
                    <span className={(p.priceChange24hPct ?? 0) >= 0 ? 'pos' : 'neg'}>
                      {fmtPctSigned(p.priceChange24hPct)}
                    </span>
                  </div>
                </div>
              ))}
          </div>

          <div className="attr-strip">
            <span>
              On-chain data provided by{' '}
              <a href="https://www.geckoterminal.com/" target="_blank" rel="noreferrer">
                GeckoTerminal
              </a>
            </span>
            <span>
              <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noreferrer">
                Powered by CoinGecko API
              </a>
            </span>
          </div>
        </aside>

        {/* Right Workspace */}
        <section className="main-col">
          {txBanner && (
            <div
              className={`banner banner-${txBanner.kind}`}
              style={{
                position: 'sticky',
                top: 8,
                zIndex: 20,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 10
              }}
            >
              <span>
                {txBanner.text}{' '}
                {txBanner.url && (
                  <a href={txBanner.url} target="_blank" rel="noreferrer" style={{ fontWeight: 700 }}>
                    {txBanner.linkLabel || 'View on Solana Explorer ->'}
                  </a>
                )}
              </span>
              <button
                type="button"
                className="chip"
                aria-label="Dismiss notification"
                onClick={() => setTxBanner(null)}
              >
                ×
              </button>
            </div>
          )}
          {analysisError && <div className="banner banner-fail">{analysisError}</div>}

          {!analysis && analysisLoading && (
            <div className="panel" style={{ padding: 28, color: 'var(--muted)' }}>
              Running CoinGecko market bundle + live Solana Mainnet RPC mint audit...
            </div>
          )}

          {analysis && liveEval && (
            <>
              {/* Verdict Header */}
              <div className="verdict-card">
                <div className="token-id-block">
                  <h1>
                    {symbol}
                    <span style={{ fontSize: 14, color: 'var(--muted)', fontWeight: 500 }}>
                      {analysis.tokenInfo?.name || analysis.primaryPool?.baseName}
                    </span>
                    <span className="num" style={{ fontSize: 16, color: 'var(--cyan)' }}>
                      {formatUsdPrice(livePrice)}
                    </span>
                  </h1>
                  <div className="mint-line num">
                    <span>Mint: {analysis.mint}</span>
                    <button
                      type="button"
                      className="chip"
                      onClick={() => navigator.clipboard?.writeText(analysis.mint)}
                    >
                      Copy Mint
                    </button>
                    <a
                      href={`https://solscan.io/token/${analysis.mint}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Solscan -&gt;
                    </a>
                  </div>
                </div>

                <div className="verdict-badges">
                  <div className="score-box">
                    <div
                      className="score-val num"
                      style={{
                        color:
                          liveEval.riskScore >= 70
                            ? 'var(--emerald)'
                            : liveEval.riskScore >= 45
                              ? 'var(--amber)'
                              : 'var(--rose)'
                      }}
                    >
                      {liveEval.riskScore}/100
                    </div>
                    <div className="score-lbl">Safety Score</div>
                  </div>

                  <div className="score-box">
                    <div className="score-val num" style={{ color: 'var(--text)' }}>
                      ${liveEval.maxSafeSizeUsd.toLocaleString()}
                    </div>
                    <div className="score-lbl">Safe Max Size</div>
                  </div>

                  <span className={`verdict-pill v-${liveEval.verdict}`}>
                    {liveEval.verdict === 'CAP_SIZE' ? 'CAP SIZE' : liveEval.verdict}
                  </span>

                  {liveEval.verdict === 'CAP_SIZE' && liveEval.maxSafeSizeUsd >= 100 && (
                    <button
                      type="button"
                      className="btn btn-amber"
                      onClick={() => setTradeSizeUsd(Math.max(100, liveEval.maxSafeSizeUsd))}
                    >
                      Apply Safe Cap (${liveEval.maxSafeSizeUsd.toLocaleString()})
                    </button>
                  )}
                </div>
              </div>

              {/* Guardrail Sliders */}
              <div className="panel">
                <div className="panel-head">
                  <h2 className="panel-title">Interactive Pre-Trade Guardrails (Instant Shared-Engine Recalculation)</h2>
                  <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                    Solves max safe size keeping slippage &le; {maxSlippageBps} bps AND 24h 95% VaR &le; ${riskBudgetUsd}
                  </span>
                </div>
                <div className="sliders-grid">
                  <div className="slider-card">
                    <div className="slider-top">
                      <span>Proposed Trade Size</span>
                      <b className="num">${tradeSizeUsd.toLocaleString()}</b>
                    </div>
                    <input
                      type="range"
                      min={100}
                      max={50000}
                      step={100}
                      value={tradeSizeUsd}
                      onChange={(e) => setTradeSizeUsd(Number(e.target.value))}
                    />
                  </div>
                  <div className="slider-card">
                    <div className="slider-top">
                      <span>Max Round-Trip Slippage</span>
                      <b className="num">
                        {maxSlippageBps} bps ({(maxSlippageBps / 100).toFixed(2)}%)
                      </b>
                    </div>
                    <input
                      type="range"
                      min={25}
                      max={500}
                      step={25}
                      value={maxSlippageBps}
                      onChange={(e) => setMaxSlippageBps(Number(e.target.value))}
                    />
                  </div>
                  <div className="slider-card">
                    <div className="slider-top">
                      <span>24h 95% VaR Risk Budget</span>
                      <b className="num">${riskBudgetUsd.toLocaleString()}</b>
                    </div>
                    <input
                      type="range"
                      min={25}
                      max={2500}
                      step={25}
                      value={riskBudgetUsd}
                      onChange={(e) => setRiskBudgetUsd(Number(e.target.value))}
                    />
                  </div>
                </div>

                {liveEval.blockers.map((b, i) => (
                  <div key={i} className="banner banner-fail">
                    <b>BLOCKED:</b> {b}
                  </div>
                ))}
                {liveEval.warnings.map((w, i) => (
                  <div key={i} className="banner banner-warn">
                    <b>GUARDRAIL WARNING:</b> {w}
                  </div>
                ))}
              </div>

              {/* 3-Column Metrics Grid */}
              <div className="cards-3">
                {/* Execution & Split Router */}
                <div className="panel">
                  <div className="panel-head">
                    <h2 className="panel-title">Execution &amp; Multi-Pool Split Router</h2>
                    <span className="num pos" style={{ fontSize: 11 }}>
                      Saves {liveEval.routing.bpsSaved} bps
                    </span>
                  </div>
                  <div className="kv-list">
                    <div className="kv">
                      <span>Best Single-Pool RT</span>
                      <b>
                        {liveEval.routing.singlePool.roundTripBps} bps ({liveEval.routing.singlePool.roundTripPct}%)
                      </b>
                    </div>
                    <div className="kv">
                      <span>Optimal Split RT Cost</span>
                      <b style={{ color: liveEval.routing.splitRoute.roundTripBps <= maxSlippageBps ? 'var(--emerald)' : 'var(--amber)' }}>
                        {liveEval.routing.splitRoute.roundTripBps} bps ({liveEval.routing.splitRoute.roundTripPct}%)
                      </b>
                    </div>
                    <div className="kv">
                      <span>Entry / Exit Impact</span>
                      <b>
                        {liveEval.routing.splitRoute.entryImpactBps} / {liveEval.routing.splitRoute.exitImpactBps} bps
                      </b>
                    </div>
                    <div className="kv">
                      <span>2x LP Fees + Priority Gas</span>
                      <b>
                        {liveEval.routing.splitRoute.lpFeeRoundTripBps} + {liveEval.routing.splitRoute.gasRoundTripBps} bps
                      </b>
                    </div>
                    <div className="kv">
                      <span>Required Breakeven Move</span>
                      <b className="pos">+{liveEval.routing.splitRoute.breakevenPct}%</b>
                    </div>
                    {(jupLoading || liveJupiterQuote?.quote) && (
                      <div className="kv">
                        <span>
                          Jupiter Live Entry (${(liveJupiterQuote?.sizeUsd ?? tradeSizeUsd).toLocaleString()})
                        </span>
                        <b className="num" style={{ color: 'var(--cyan)' }}>
                          {jupLoading
                            ? 'Refreshing...'
                            : liveJupiterQuote?.quote
                              ? `${liveJupiterQuote.quote.entryImpactBps} bps${
                                  liveJupiterQuote.quote.routes.length > 0
                                    ? ` (${liveJupiterQuote.quote.routes.slice(0, 2).join(' + ')})`
                                    : ''
                                }`
                              : 'n/a'}
                        </b>
                      </div>
                    )}
                  </div>
                  <div style={{ marginTop: 10 }}>
                    {liveEval.routing.allocations.slice(0, 3).map((a) => (
                      <div key={a.poolAddress} className="split-bar-row">
                        <div className="split-bar-head num">
                          <span>
                            {a.dexId} (${Math.round(a.reserveUsd / 1000)}k TVL)
                          </span>
                          <span>
                            {a.weightPct}% (${Math.round(a.amountUsd)})
                          </span>
                        </div>
                        <div className="bar-track">
                          <div className="bar-fill" style={{ width: `${a.weightPct}%` }} />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Live Solana Mainnet RPC Audit */}
                <div className="panel">
                  <div className="panel-head">
                    <h2 className="panel-title">Solana On-Chain Authority Audit</h2>
                    <span style={{ fontSize: 11, color: analysis.mintAudit.rpcReachable ? 'var(--emerald)' : 'var(--amber)' }}>
                      {analysis.mintAudit.rpcReachable ? 'Mainnet RPC Live' : 'Degraded'}
                    </span>
                  </div>
                  <div className="kv-list">
                    <div className="kv">
                      <span>Token Program</span>
                      <b>{analysis.mintAudit.tokenProgram}</b>
                    </div>
                    <div className="kv">
                      <span>Freeze Authority</span>
                      <b className={analysis.mintAudit.freezeAuthority && !analysis.mintAudit.isStableOrRwa ? 'neg' : 'pos'}>
                        {analysis.mintAudit.freezeAuthority ? 'ACTIVE' : 'Revoked (Safe)'}
                      </b>
                    </div>
                    <div className="kv">
                      <span>Mint Authority</span>
                      <b className={analysis.mintAudit.mintAuthority && !analysis.mintAudit.isStableOrRwa ? 'status-WARN' : 'pos'}>
                        {analysis.mintAudit.mintAuthority ? 'ACTIVE' : 'Revoked (Fixed)'}
                      </b>
                    </div>
                    <div className="kv">
                      <span>Top-1 / Top-10 Holders</span>
                      <b>
                        {analysis.mintAudit.top1HolderPct != null ? `${analysis.mintAudit.top1HolderPct}%` : 'n/a'} /{' '}
                        {analysis.mintAudit.top10HolderPct != null ? `${analysis.mintAudit.top10HolderPct}%` : 'n/a'}
                      </b>
                    </div>
                    <div className="kv">
                      <span>CoinGecko GT Score</span>
                      <b>{analysis.tokenInfo?.gtScore != null ? `${analysis.tokenInfo.gtScore.toFixed(1)}/100` : 'n/a'}</b>
                    </div>
                    <div className="kv">
                      <span>DEX vs CoinGecko Basis</span>
                      <b>{analysis.cexBasisPct != null ? fmtPctSigned(analysis.cexBasisPct) : 'DEX-only'}</b>
                    </div>
                  </div>
                </div>

                {/* Tail Risk & Flow */}
                <div className="panel">
                  <div className="panel-head">
                    <h2 className="panel-title">72h Tail Risk &amp; Order Flow</h2>
                    <span className="num" style={{ fontSize: 11, color: 'var(--muted)' }}>
                      Score: {liveEval.scoreBreakdown.volatility}/25
                    </span>
                  </div>
                  <div className="kv-list">
                    <div className="kv">
                      <span>Total Pool Liquidity</span>
                      <b>{fmtCompactUsd(liveEval.totalLiquidityUsd)}</b>
                    </div>
                    <div className="kv">
                      <span>Annualized Realized Vol</span>
                      <b>{analysis.ohlcvMetrics.annVolPct}%</b>
                    </div>
                    <div className="kv">
                      <span>24h 95% Historical VaR</span>
                      <b className={liveEval.expectedVarLossUsd > riskBudgetUsd ? 'neg' : ''}>
                        -{analysis.ohlcvMetrics.var95Pct}% (-${liveEval.expectedVarLossUsd})
                      </b>
                    </div>
                    <div className="kv">
                      <span>72h Max Drawdown</span>
                      <b className="neg">-{analysis.ohlcvMetrics.maxDrawdownPct}%</b>
                    </div>
                    <div className="kv">
                      <span>Live Swaps Buy Pressure</span>
                      <b className={analysis.tradeFlow.buyPressurePct >= 50 ? 'pos' : 'neg'}>
                        {analysis.tradeFlow.buyPressurePct}% ({analysis.tradeFlow.sampleCount} ticks)
                      </b>
                    </div>
                    <div className="kv">
                      <span>24h Turnover (Vol / TVL)</span>
                      <b>{liveEval.volToLiqRatio}x</b>
                    </div>
                  </div>
                </div>
              </div>

              {/* 2-Column Charts */}
              <div className="charts-2">
                <div className="panel">
                  <div className="panel-head">
                    <h2 className="panel-title">72h Hourly Price &amp; Drawdown Envelope</h2>
                    <span className="num" style={{ fontSize: 11, color: 'var(--muted)' }}>
                      {analysis.candles.length} hourly bars
                    </span>
                  </div>
                  <OhlcvPriceChart candles={analysis.candles} maxDdPct={analysis.ohlcvMetrics.maxDrawdownPct} />
                </div>

                <div className="panel">
                  <div className="panel-head">
                    <h2 className="panel-title">Slippage Curve: Single Pool vs Optimal Split ($250 - $50K)</h2>
                    <span className="num" style={{ fontSize: 11, color: 'var(--cyan)' }}>
                      Selected: ${tradeSizeUsd.toLocaleString()}
                    </span>
                  </div>
                  <SlippageImpactChart
                    curve={liveEval.slippageCurve}
                    currentSizeUsd={tradeSizeUsd}
                    maxSlippageBps={maxSlippageBps}
                  />
                </div>
              </div>

              {/* Smart-Money Top Traders & Top Holders (CoinGecko Analyst Pro) */}
              {((analysis.topTraders && analysis.topTraders.length > 0) ||
                (analysis.topHolders && analysis.topHolders.length > 0)) && (
                <div className="charts-2">
                  <div className="panel">
                    <div className="panel-head">
                      <h2 className="panel-title">Smart-Money Top Traders (CoinGecko Pro)</h2>
                      <span style={{ fontSize: 11, color: 'var(--emerald)' }}>Realized PnL</span>
                    </div>
                    <table className="ledger-table">
                      <thead>
                        <tr>
                          <th>Wallet</th>
                          <th>Realized PnL</th>
                          <th>Bought / Sold</th>
                          <th>Txs</th>
                        </tr>
                      </thead>
                      <tbody className="num">
                        {(analysis.topTraders || []).map((t) => (
                          <tr key={t.address}>
                            <td>
                              <a href={t.explorerUrl} target="_blank" rel="noreferrer">
                                {t.address.slice(0, 5)}..{t.address.slice(-4)}
                              </a>{' '}
                              <button
                                type="button"
                                className="chip"
                                style={{ marginLeft: 4 }}
                                onClick={() => openWalletPnlAudit(t.address)}
                              >
                                PnL
                              </button>
                            </td>
                            <td className={t.realizedPnlUsd >= 0 ? 'pos' : 'neg'}>
                              {t.realizedPnlUsd >= 0 ? '+' : ''}
                              {fmtCompactUsd(t.realizedPnlUsd)}
                            </td>
                            <td>
                              {fmtCompactUsd(t.totalBuyUsd)} / {fmtCompactUsd(t.totalSellUsd)}
                            </td>
                            <td>
                              {t.totalBuyCount}B / {t.totalSellCount}S
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="panel">
                    <div className="panel-head">
                      <h2 className="panel-title">Top On-Chain Holders (CoinGecko Pro)</h2>
                      <span className="num" style={{ fontSize: 11, color: 'var(--muted)' }}>
                        Top-10: {analysis.mintAudit.top10HolderPct != null ? `${analysis.mintAudit.top10HolderPct}%` : 'n/a'}
                      </span>
                    </div>
                    <table className="ledger-table">
                      <thead>
                        <tr>
                          <th>#</th>
                          <th>Holder / Label</th>
                          <th>Share</th>
                          <th>Value (USD)</th>
                        </tr>
                      </thead>
                      <tbody className="num">
                        {(analysis.topHolders || []).slice(0, 5).map((h) => (
                          <tr key={h.address}>
                            <td>#{h.rank}</td>
                            <td>
                              <a href={`https://solscan.io/account/${h.address}`} target="_blank" rel="noreferrer">
                                {h.label || `${h.address.slice(0, 5)}..${h.address.slice(-4)}`}
                              </a>
                            </td>
                            <td>{h.percentage.toFixed(2)}%</td>
                            <td>{fmtCompactUsd(h.valueUsd)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Guarded Solana Devnet Execution Bar */}
              <div className="exec-bar">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <div className="tabs">
                    <button
                      type="button"
                      className={`tab-btn ${side === 'LONG' ? 'active' : ''}`}
                      onClick={() => setSide('LONG')}
                    >
                      LONG Paper
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${side === 'SHORT' ? 'active' : ''}`}
                      onClick={() => setSide('SHORT')}
                    >
                      SHORT Paper
                    </button>
                  </div>
                  <span className="memo-preview" title={memoPreview}>
                    {memoPreview}
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {liveEval.verdict === 'BLOCK' && (
                    <label style={{ fontSize: 11, color: '#fda4af', display: 'flex', alignItems: 'center', gap: 4 }}>
                      <input
                        type="checkbox"
                        checked={overrideBlock}
                        onChange={(e) => setOverrideBlock(e.target.checked)}
                      />
                      Override Block
                    </label>
                  )}
                  <button type="button" className="btn" onClick={handleOpenBlinkPreview}>
                    Preview Solana Blink
                  </button>
                  <button
                    type="button"
                    className={`btn ${liveEval.verdict === 'BLOCK' ? 'btn-danger' : 'btn-primary'}`}
                    disabled={txBusy || (liveEval.verdict === 'BLOCK' && !overrideBlock)}
                    onClick={handleExecuteTrade}
                  >
                    {txBusy ? 'Signing Devnet Tx...' : `Sign & Attest ${side} $${tradeSizeUsd} (Devnet)`}
                  </button>
                </div>
              </div>
            </>
          )}

          {/* On-Chain Attested Paper Portfolio */}
          <div className="panel">
            <div className="panel-head">
              <h2 className="panel-title">On-Chain Attested Paper Portfolio (Net of Round-Trip Slippage)</h2>
              <div className="num" style={{ fontSize: 12 }}>
                Total Net PnL:{' '}
                <b className={totalPnlUsd >= 0 ? 'pos' : 'neg'}>
                  {totalPnlUsd >= 0 ? '+' : ''}${totalPnlUsd.toFixed(2)}
                </b>
              </div>
            </div>

            {positions.length === 0 ? (
              <div style={{ color: 'var(--muted)', fontSize: 12 }}>
                No paper trades attested yet. Select a token, tune your slippage/VaR guardrails, and click{' '}
                <b>Sign &amp; Attest</b> to anchor an SPL Memo verification on Solana Devnet.
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="ledger-table">
                  <thead>
                    <tr>
                      <th>Token</th>
                      <th>Side</th>
                      <th>Size</th>
                      <th>Entry Price</th>
                      <th>Mark Price</th>
                      <th>Slippage Deducted</th>
                      <th>Net PnL</th>
                      <th>Devnet Attestation</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody className="num">
                    {positions.map((pos) => {
                      const grossMove =
                        pos.side === 'LONG'
                          ? (pos.currentPriceUsd - pos.entryPriceUsd) / Math.max(1e-12, pos.entryPriceUsd)
                          : (pos.entryPriceUsd - pos.currentPriceUsd) / Math.max(1e-12, pos.entryPriceUsd);
                      const pnlUsd =
                        pos.status === 'CLOSED'
                          ? pos.closedPnlUsd ?? 0
                          : pos.sizeUsd * (grossMove - pos.entrySlippageBps / 10000);
                      return (
                        <tr key={pos.id}>
                          <td>
                            <b>{pos.symbol}</b>{' '}
                            <span style={{ color: 'var(--muted)', fontSize: 10 }}>{pos.verdictAtEntry}</span>
                          </td>
                          <td>{pos.side}</td>
                          <td>${pos.sizeUsd.toLocaleString()}</td>
                          <td>{formatUsdPrice(pos.entryPriceUsd)}</td>
                          <td>{formatUsdPrice(pos.currentPriceUsd)}</td>
                          <td>-{pos.entrySlippageBps} bps</td>
                          <td className={pnlUsd >= 0 ? 'pos' : 'neg'}>
                            {pnlUsd >= 0 ? '+' : ''}${pnlUsd.toFixed(2)}
                          </td>
                          <td>
                            {pos.openTxSig ? (
                              <a
                                href={`https://explorer.solana.com/tx/${pos.openTxSig}?cluster=devnet`}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {pos.openTxSig.slice(0, 8)}..
                              </a>
                            ) : (
                              <span style={{ color: 'var(--muted)' }}>Local paper</span>
                            )}
                          </td>
                          <td>
                            {pos.status === 'OPEN' ? (
                              <button type="button" className="chip" onClick={() => handleClosePosition(pos)}>
                                Close
                              </button>
                            ) : (
                              <span style={{ color: 'var(--muted)' }}>Closed</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </main>

      {walletModalOpen && (
        <div className="modal-backdrop" onClick={() => setWalletModalOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head">
              <h2 className="panel-title">CoinGecko Pro · Solana Wallet PnL &amp; Risk Auditor</h2>
              <button type="button" className="btn" onClick={() => setWalletModalOpen(false)}>
                Close
              </button>
            </div>
            <form
              className="search-row"
              style={{ marginTop: 0, marginBottom: 12 }}
              onSubmit={(e) => {
                e.preventDefault();
                openWalletPnlAudit(walletQueryInput);
              }}
            >
              <input
                type="text"
                className="search-input num"
                placeholder="Enter Solana wallet address..."
                value={walletQueryInput}
                onChange={(e) => setWalletQueryInput(e.target.value)}
              />
              <button type="submit" className="btn btn-primary" disabled={walletPnlLoading}>
                {walletPnlLoading ? 'Loading...' : 'Audit Wallet'}
              </button>
            </form>
            {walletPnlError && <div className="banner banner-fail">{walletPnlError}</div>}
            {walletPnlData && (
              <>
                <div className="sliders-grid" style={{ marginBottom: 12 }}>
                  <div className="slider-card">
                    <div className="slider-top">
                      <span>Total Realized PnL</span>
                      <b className={`num ${walletPnlData.totalRealizedPnlUsd >= 0 ? 'pos' : 'neg'}`}>
                        {walletPnlData.totalRealizedPnlUsd >= 0 ? '+' : ''}
                        {fmtCompactUsd(walletPnlData.totalRealizedPnlUsd)}
                      </b>
                    </div>
                  </div>
                  <div className="slider-card">
                    <div className="slider-top">
                      <span>Total Unrealized PnL</span>
                      <b className={`num ${walletPnlData.totalUnrealizedPnlUsd >= 0 ? 'pos' : 'neg'}`}>
                        {walletPnlData.totalUnrealizedPnlUsd >= 0 ? '+' : ''}
                        {fmtCompactUsd(walletPnlData.totalUnrealizedPnlUsd)}
                      </b>
                    </div>
                  </div>
                  <div className="slider-card">
                    <div className="slider-top">
                      <span>Solana Tokens Traded</span>
                      <b className="num">{walletPnlData.totalTokens}</b>
                    </div>
                  </div>
                </div>
                <table className="ledger-table">
                  <thead>
                    <tr>
                      <th>Token</th>
                      <th>Symbol</th>
                      <th>Realized PnL</th>
                      <th>Unrealized PnL</th>
                    </tr>
                  </thead>
                  <tbody className="num">
                    {walletPnlData.tokenStats.map((ts) => (
                      <tr key={ts.address}>
                        <td>{ts.name}</td>
                        <td>{ts.symbol}</td>
                        <td className={ts.realizedPnlUsd >= 0 ? 'pos' : 'neg'}>
                          {ts.realizedPnlUsd >= 0 ? '+' : ''}
                          {fmtCompactUsd(ts.realizedPnlUsd)}
                        </td>
                        <td className={(ts.unrealizedPnlUsd ?? 0) >= 0 ? 'pos' : 'neg'}>
                          {ts.unrealizedPnlUsd == null
                            ? 'n/a'
                            : `${ts.unrealizedPnlUsd >= 0 ? '+' : ''}${fmtCompactUsd(ts.unrealizedPnlUsd)}`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </div>
        </div>
      )}

      {blinkModalJson && (
        <div className="modal-backdrop" onClick={() => setBlinkModalJson(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head">
              <h2 className="panel-title">Live Solana Action / Blink Spec Payload (/api/actions/guard)</h2>
              <button type="button" className="btn" onClick={() => setBlinkModalJson(null)}>
                Close
              </button>
            </div>
            <p style={{ color: 'var(--muted)', fontSize: 12, marginTop: 0 }}>
              Blinks-compatible wallets (Phantom, Dialect, Solflare) call <code>GET /actions.json</code> and{' '}
              <code>/api/actions/guard</code> directly to render pre-trade risk limits before signing on Solana.
            </p>
            <pre className="json-box">{blinkModalJson}</pre>
          </div>
        </div>
      )}

      <footer className="footer">
        <div>
          <b>SlipGuard</b> · Built for CoinGecko × Solana Long Tail Hackathon (Trading &amp; Financial Markets)
        </div>
        <div>
          Price data by{' '}
          <a href="https://www.coingecko.com/" target="_blank" rel="noreferrer">
            CoinGecko
          </a>{' '}
          · On-chain pool, OHLCV &amp; swap data provided by{' '}
          <a href="https://www.geckoterminal.com/" target="_blank" rel="noreferrer">
            GeckoTerminal
          </a>{' '}
          · Chain state verified via Solana Mainnet &amp; Devnet RPC
        </div>
      </footer>
    </div>
  );
}
