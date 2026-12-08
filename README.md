# SlipGuard — Solana Long-Tail Liquidity, Rug-Risk & Execution Guardrail Terminal

**Pre-trade solvency, slippage, tail-risk, and SPL authority verification for long-tail Solana tokens — powered by CoinGecko & GeckoTerminal APIs and live Solana RPC.**

Built for the **CoinGecko x Solana Long Tail Hackathon — Trading & Financial Markets with CoinGecko Data**.

- **Live Interactive Terminal**: https://slipguard-solana.onrender.com
- **Live Solana Action / Blink Endpoint**: https://slipguard-solana.onrender.com/api/actions/guard
- **Narrated 1080p Demo Video**: https://youtu.be/lpb7fN3fO1Q
- **GitHub Repository**: https://github.com/3371403449/slipguard-solana

> *"Are the numbers right, and is the risk handled?"*  
> Most Solana meme and long-tail trading bots execute blind market swaps into shallow pools, ignore exit impact, miss freeze authorities, and blow past tail-risk limits. **SlipGuard** models round-trip execution cost across multiple DEX pools, verifies on-chain mint authorities live against Solana Mainnet RPC, sizes positions strictly within user-defined slippage and 24h 95% VaR limits, and anchors pre-trade guardrail attestations on Solana Devnet.

---

## Key Capabilities

1. **Multi-Pool Optimal Split Router (`shared/risk-engine.ts`)**
   - Fetches every active pool for a Solana token across Raydium, PumpSwap, Meteora DLMM/DAMM, and Orca Whirlpools.
   - Allocates order size proportionally to effective one-sided liquidity depth (`w_i = effDepth_i / sum(effDepth)`) with CLMM depth weighting (`0.85x`) and exact constant-product price impact modeling (`dx / (X + dx)`).
   - Computes **Round-Trip Execution Cost** (entry impact + exit impact + 2x LP fees + Solana priority fee), **Required Breakeven Move %**, and **bps saved vs. best single pool**.

2. **72-Hour Realized Tail Risk & Order-Flow Diagnostics**
   - Calculates **Annualized Realized Volatility**, **24h 95% Historical VaR** (rolling 24h return tail percentile), **Peak-to-Trough Max Drawdown**, and live **Buy/Sell Order-Flow Pressure** from recent swap ticks.
   - Compares DEX execution price against CoinGecko spot reference (`DEX vs CoinGecko Basis %`).

3. **Three-State Pre-Trade Guardrail Verdict (`ALLOW` / `CAP SIZE` / `BLOCK`)**
   - Solves exact **`maxSafeSizeUsd`** via bisection keeping both split round-trip slippage `<= maxSlippageBps` AND expected 24h 95% VaR loss `<= riskBudgetUsd`.
   - **Hard `BLOCK`** triggers automatically on active non-stablecoin `Freeze Authority`, aggregate pool TVL `< $15,000`, Top-10 holder concentration `> 85%`, round-trip cost `> 2x` slippage limit, or Composite Safety Score `< 35/100`.
   - Shared deterministic TypeScript engine (`shared/risk-engine.ts`) runs identically on both the Node backend and React client for instant zero-drift slider recalculation.

4. **Solana Devnet Attested Paper Portfolio & Solana Actions (Blinks)**
   - Built-in **1-click Devnet Burner Wallet** (`Keypair.generate()` in `localStorage`) + Phantom/Solflare wallet adapter support so any trader or judge can sign and broadcast SPL Memo attestations (`SlipGuard/v1|...`) without risking real capital.
   - Spec-compliant **Solana Action / Blink** endpoints (`GET /actions.json`, `GET /api/actions/guard`, `POST /api/actions/guard`) allowing Blinks-capable wallets to render live risk audits and Safe Cap buttons inline.

---

## Screenshots

### 1. Live Trending Guardrail Block (`Poppy` — Shallow Pool `749.1 bps` Round-Trip Caught)
![SlipGuard Terminal Block Guardrail](docs/screenshots/1-terminal.png)

### 2. Deep-Liquidity Multi-Pool Split, Smart-Money & `ALLOW` Audit (`JUP` — `89/100` Safety Score, CoinGecko Pro + Solana RPC)
![SlipGuard Terminal Allow Audit](docs/screenshots/2-healthy-allow.png)

### 3. Live Solana Action / Blink Spec Payload (`GET /api/actions/guard`)
![SlipGuard Solana Action Blink Modal](docs/screenshots/3-blink-modal.png)

### 4. CoinGecko Pro Smart-Money Wallet PnL Auditor (`GET /onchain/wallets/{address}/pnl`)
![SlipGuard Wallet PnL Auditor](docs/screenshots/4-wallet-pnl.png)

---

## How CoinGecko API is Used

All CoinGecko and GeckoTerminal requests are routed exclusively through the Node/Express server proxy (`server/coingecko.ts`) with in-memory TTL caching, request deduplication, and zero client-side key exposure:

- **API Tier Support**: Automatically uses CoinGecko Analyst / Pro (`https://pro-api.coingecko.com/api/v3` via `COINGECKO_PRO_API_KEY`) or Demo (`COINGECKO_DEMO_API_KEY`), with clean fallback and adaptive pacing on GeckoTerminal & CoinGecko public endpoints (`GET https://api.geckoterminal.com/api/v2` + `GET https://api.coingecko.com/api/v3`).
- **Live Solana Pool Discovery**:
  - `GET /onchain/networks/solana/trending_pools?include=base_token,quote_token,dex`
  - `GET /onchain/networks/solana/new_pools?include=base_token,quote_token,dex`
  - `GET /onchain/pools/megafilter?networks=solana&reserve_in_usd_min=100000&h24_volume_usd_min=50000&sort=h24_tx_count_desc` — Analyst/Pro deep-liquidity pool scanner (`Liquid Pro` tab)
  - `GET /onchain/search/pools?query={q}&network=solana`
- **Multi-Pool Routing, Risk, Smart-Money & Microstructure Bundle**:
  - `GET /onchain/networks/solana/tokens/{mint}/pools` — discovers competing DEX pools to compute optimal split weights
  - `GET /onchain/networks/solana/tokens/{mint}/info` — retrieves CoinGecko GT Security Score, metadata, and fallback holder distribution
  - `GET /onchain/networks/solana/tokens/{mint}/top_holders?holders=10` — Analyst/Pro top holder concentration & USD value audit
  - `GET /onchain/networks/solana/tokens/{mint}/top_traders?traders=5` — Analyst/Pro smart-money realized PnL & buy/sell flow leaderboard
  - `GET /onchain/wallets/{address}/pnl?networks=solana` — Analyst/Pro full Solana wallet realized/unrealized PnL and per-token breakdown (`Wallet PnL Audit` modal)
  - `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=72&currency=usd` — drives realized volatility, 24h 95% Historical VaR, max drawdown, and the 72h SVG price chart
  - `GET /onchain/networks/solana/pools/{pool}/trades?trade_volume_in_usd_greater_than=10` — computes live buy/sell swap pressure
  - `GET /simple/price?ids=solana&vs_currencies=usd` & `GET /simple/token_price/solana` — retrieves live SOL/USD gas pricing and DEX-vs-CoinGecko spot basis

On-chain pool, OHLCV, and swap data provided by [GeckoTerminal](https://www.geckoterminal.com/). Market & reference price data by [CoinGecko](https://www.coingecko.com/).

---

## How Solana is Used

1. **Live Mainnet RPC Mint & Concentration Audit (`server/solana.ts`)**
   - Uses `@solana/web3.js` `Connection.getParsedAccountInfo` against Solana Mainnet (`SOLANA_MAINNET_RPC`) to inspect the mint's live `Token Program` (`SPL Token` vs `Token-2022`), `decimals`, `supply`, **`mintAuthority`**, and **`freezeAuthority`**.
   - Calls `getTokenLargestAccounts` to calculate live Top-1 and Top-10 holder concentration directly from chain state.

2. **Devnet SPL Memo Guardrail Attestations (`server/solana.ts`, `client/src/lib/wallet.ts`)**
   - Builds real unsigned Solana Devnet transactions (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) embedding compact deterministic guardrail verdicts (`<= 180` bytes: `SlipGuard/v1|SYM(mint)|SIDE|VERDICT|$SIZE|rt=XXbps|var=X.X%|liq=$XXk|score=XX/100`).
   - Supports signing via Phantom/Solflare browser wallets or the built-in Devnet Burner Wallet (`Keypair.generate()`), broadcasts signed transactions (`sendRawTransaction`), and links directly to Solana Explorer (`?cluster=devnet`).

3. **Solana Actions / Blinks & Live Jupiter Quote Cross-Check (`GET /actions.json`, `GET|POST /api/actions/guard`, `server/solana.ts`)**
   - Serves CORS-enabled Solana Action v2.1.3 metadata (`X-Blockchain-Ids: solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`) exposing live pre-trade safety scores, Safe Cap quick actions, and serialized Devnet attestation transactions.
   - Cross-checks analytical AMM slippage against live Jupiter Aggregator v1 routing (`https://lite-api.jup.ag/swap/v1/quote`) inline on the Execution card.

---

## Quick Start & Local Setup

### Prerequisites
- Node.js `>= 20` (tested on Node `v24.18.0`)

### 1. Install dependencies & configure environment
```bash
git clone https://github.com/3371403449/slipguard-solana.git
cd slipguard-solana
npm install
cp .env.example .env
```

Inspect `.env.example` — add your CoinGecko Analyst/Pro API key to `COINGECKO_PRO_API_KEY=` for 500 req/min throughput (optional: works out of the box with empty keys via GeckoTerminal Public + CoinGecko Public fallback):
```env
PORT=3000
COINGECKO_PRO_API_KEY=
COINGECKO_DEMO_API_KEY=
SOLANA_MAINNET_RPC=https://api.mainnet-beta.solana.com
SOLANA_DEVNET_RPC=https://api.devnet.solana.com
```

### 2. Run Unit Tests
```bash
npm test
```

### 3. Run in Development Mode (API on `:3001` + Vite HMR on `:5173`)
```bash
npm run dev
```

### 4. Build & Run Production Server (Single Port `:3000`)
```bash
npm run build
npm start
```
Then open `http://localhost:3000`.

---

## Project Structure

- `shared/risk-engine.ts` — Pure deterministic slippage, multi-pool split router, OHLCV VaR/volatility/drawdown, and guardrail verdict engine shared between backend and frontend.
- `server/coingecko.ts` — Server-side CoinGecko & GeckoTerminal API client with TTL cache, request pacing, and key isolation.
- `server/solana.ts` — Solana Mainnet mint/authority inspector & Devnet SPL Memo transaction builder/broadcaster.
- `server/index.ts` — Express API, static bundle server, and Solana Actions/Blinks routes.
- `client/src/App.tsx`, `client/src/components/Charts.tsx`, `client/src/lib/wallet.ts` — Obsidian financial terminal UI, custom SVG price/slippage charts, wallet adapters, and paper-trading ledger.
- `tests/risk-engine.test.ts` — Unit tests covering AMM slippage, multi-pool splitting, OHLCV tail risk, `BLOCK`/`CAP_SIZE`/`ALLOW` enforcement, and Memo formatting.

---

## Demo Video

- **1m 41s 1080p Narrated Demo Video**: https://youtu.be/lpb7fN3fO1Q

---

## License

MIT License — see [LICENSE](LICENSE).
