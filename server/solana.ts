import { Connection, LAMPORTS_PER_SOL, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import type { OnchainMintAudit } from '../shared/risk-engine.js';

export const SPL_MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

const KNOWN_STABLE_OR_RWA_MINTS = new Set([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD
  'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA'  // USDS
]);

let mainnetConn: Connection | null = null;
let devnetConn: Connection | null = null;

function getMainnetConn(): Connection {
  if (!mainnetConn) {
    mainnetConn = new Connection(process.env.SOLANA_MAINNET_RPC || 'https://api.mainnet-beta.solana.com', {
      commitment: 'confirmed'
    });
  }
  return mainnetConn;
}

function getDevnetConn(): Connection {
  if (!devnetConn) {
    devnetConn = new Connection(process.env.SOLANA_DEVNET_RPC || 'https://api.devnet.solana.com', {
      commitment: 'confirmed'
    });
  }
  return devnetConn;
}

const mintCache = new Map<string, { expiresAt: number; data: OnchainMintAudit }>();

/**
 * Inspects live Solana Mainnet account state for an SPL/Token-2022 mint:
 * extracts mintAuthority, freezeAuthority, decimals, supply, and top-10 largest holders %.
 */
export async function inspectSolanaMint(mintAddress: string): Promise<OnchainMintAudit> {
  const now = Date.now();
  const cached = mintCache.get(mintAddress);
  if (cached && cached.expiresAt > now) return cached.data;

  let mintPk: PublicKey;
  try {
    mintPk = new PublicKey(mintAddress);
  } catch {
    return {
      mint: mintAddress,
      rpcReachable: false,
      tokenProgram: 'Unknown',
      decimals: null,
      supplyFormatted: null,
      mintAuthority: null,
      freezeAuthority: null,
      top1HolderPct: null,
      top10HolderPct: null,
      largestHoldersCount: 0,
      error: 'Invalid Solana public key'
    };
  }

  try {
    const conn = getMainnetConn();
    const [acctRes, largestRes] = await Promise.all([
      conn.getParsedAccountInfo(mintPk, 'confirmed'),
      conn.getTokenLargestAccounts(mintPk, 'confirmed').catch(() => null)
    ]);

    const val = acctRes.value;
    if (!val) {
      return {
        mint: mintAddress,
        rpcReachable: false,
        tokenProgram: 'Unknown',
        decimals: null,
        supplyFormatted: null,
        mintAuthority: null,
        freezeAuthority: null,
        top1HolderPct: null,
        top10HolderPct: null,
        largestHoldersCount: 0,
        error: 'Mint account not found on Mainnet'
      };
    }

    const ownerStr = val.owner.toBase58();
    const tokenProgram: OnchainMintAudit['tokenProgram'] =
      ownerStr === TOKEN_2022_PROGRAM_ID
        ? 'Token-2022'
        : ownerStr === SPL_TOKEN_PROGRAM_ID
          ? 'SPL Token'
          : 'Unknown';

    const info = (val.data as any)?.parsed?.info;
    const decimals = info?.decimals != null ? Number(info.decimals) : null;
    const rawSupply = info?.supply != null ? Number(info.supply) : null;
    const supplyFormatted =
      rawSupply != null && decimals != null ? rawSupply / Math.pow(10, decimals) : null;

    let top1HolderPct: number | null = null;
    let top10HolderPct: number | null = null;
    const largest = largestRes?.value || [];

    if (largest.length && rawSupply && rawSupply > 0) {
      const amounts = largest.map((h) => Number(h.amount || 0));
      top1HolderPct = Math.round((amounts[0] / rawSupply) * 1000) / 10;
      const sum10 = amounts.slice(0, 10).reduce((s, a) => s + a, 0);
      top10HolderPct = Math.min(100, Math.round((sum10 / rawSupply) * 1000) / 10);
    }

    const out: OnchainMintAudit = {
      mint: mintAddress,
      rpcReachable: true,
      tokenProgram,
      decimals,
      supplyFormatted,
      mintAuthority: info?.mintAuthority || null,
      freezeAuthority: info?.freezeAuthority || null,
      top1HolderPct,
      top10HolderPct,
      largestHoldersCount: largest.length,
      isStableOrRwa: KNOWN_STABLE_OR_RWA_MINTS.has(mintAddress)
    };
    mintCache.set(mintAddress, { expiresAt: now + 60_000, data: out });
    return out;
  } catch (err: any) {
    return {
      mint: mintAddress,
      rpcReachable: false,
      tokenProgram: 'Unknown',
      decimals: null,
      supplyFormatted: null,
      mintAuthority: null,
      freezeAuthority: null,
      top1HolderPct: null,
      top10HolderPct: null,
      largestHoldersCount: 0,
      error: String(err?.message || 'Mainnet RPC timeout').slice(0, 80)
    };
  }
}

export async function getDevnetBalanceSol(pubkeyStr: string): Promise<number> {
  const pk = new PublicKey(pubkeyStr);
  const lamports = await getDevnetConn().getBalance(pk, 'confirmed');
  return Math.round((lamports / LAMPORTS_PER_SOL) * 10000) / 10000;
}

export async function requestDevnetAirdropSol(pubkeyStr: string): Promise<{ signature: string; balanceSol: number }> {
  const conn = getDevnetConn();
  const pk = new PublicKey(pubkeyStr);
  const signature = await conn.requestAirdrop(pk, Math.round(0.5 * LAMPORTS_PER_SOL));
  const latest = await conn.getLatestBlockhash('confirmed');
  await conn.confirmTransaction({ signature, ...latest }, 'confirmed');
  const balanceSol = await getDevnetBalanceSol(pubkeyStr);
  return { signature, balanceSol };
}

/** Build an unsigned Solana Devnet SPL Memo transaction anchoring SlipGuard's guardrail verdict. */
export async function buildGuardedMemoTransaction(payerStr: string, memo: string): Promise<{
  transactionBase64: string;
  blockhash: string;
  memo: string;
}> {
  const conn = getDevnetConn();
  const payer = new PublicKey(payerStr);
  const { blockhash } = await conn.getLatestBlockhash('confirmed');

  const tx = new Transaction({
    feePayer: payer,
    recentBlockhash: blockhash
  });

  tx.add(
    new TransactionInstruction({
      keys: [{ pubkey: payer, isSigner: true, isWritable: false }],
      programId: SPL_MEMO_PROGRAM_ID,
      data: Buffer.from(memo, 'utf8')
    })
  );

  const serialized = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  return {
    transactionBase64: Buffer.from(serialized).toString('base64'),
    blockhash,
    memo
  };
}

export async function sendSignedDevnetTransaction(signedBase64: string): Promise<{
  signature: string;
  explorerUrl: string;
}> {
  const conn = getDevnetConn();
  const raw = Buffer.from(signedBase64, 'base64');
  const signature = await conn.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: 'confirmed' });
  const latest = await conn.getLatestBlockhash('confirmed');
  await conn.confirmTransaction({ signature, ...latest }, 'confirmed');
  return {
    signature,
    explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`
  };
}

export interface JupiterQuoteCheck {
  entryImpactBps: number;
  routes: string[];
  outAmount: string;
}

const jupCache = new Map<string, { expiresAt: number; data: JupiterQuoteCheck | null }>();

/** Cross-check analytical AMM impact against live Jupiter aggregator routing (USDC -> mint). */
export async function getJupiterQuoteCheck(outputMint: string, tradeSizeUsd: number): Promise<JupiterQuoteCheck | null> {
  const usdcMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  if (!outputMint || outputMint === usdcMint) return null;
  const roundedSize = Math.max(50, Math.round(tradeSizeUsd));
  const key = `${outputMint}_${roundedSize}`;
  const hit = jupCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.data;

  try {
    const amountRaw = Math.round(roundedSize * 1_000_000);
    const url = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${usdcMint}&outputMint=${encodeURIComponent(outputMint)}&amount=${amountRaw}&slippageBps=150`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) {
      jupCache.set(key, { expiresAt: Date.now() + 20_000, data: null });
      return null;
    }
    const q = (await res.json()) as any;
    const pct = Math.abs(Number(q.priceImpactPct) || 0);
    const routes: string[] = Array.from(
      new Set(
        ((q.routePlan || []) as any[])
          .map((r) => String(r?.swapInfo?.label || '').trim())
          .filter(Boolean)
      )
    ).slice(0, 4);

    const out: JupiterQuoteCheck = {
      entryImpactBps: Math.round(pct * 10000 * 10) / 10,
      routes,
      outAmount: String(q.outAmount || '0')
    };
    jupCache.set(key, { expiresAt: Date.now() + 30_000, data: out });
    return out;
  } catch {
    jupCache.set(key, { expiresAt: Date.now() + 15_000, data: null });
    return null;
  }
}
