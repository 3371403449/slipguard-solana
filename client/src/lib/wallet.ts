import { Keypair, Transaction } from '@solana/web3.js';

export type WalletMode = 'burner' | 'phantom';

export interface ActiveWallet {
  mode: WalletMode;
  pubkey: string;
}

const BURNER_STORAGE_KEY = 'slipguard_devnet_burner_secret_v1';

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function getOrCreateBurnerKeypair(): Keypair {
  try {
    const raw = localStorage.getItem(BURNER_STORAGE_KEY);
    if (raw) {
      const arr = JSON.parse(raw) as number[];
      if (Array.isArray(arr) && arr.length === 64) {
        return Keypair.fromSecretKey(Uint8Array.from(arr));
      }
    }
  } catch {
    // Regenerate cleanly if localStorage is unavailable or corrupted
  }
  const kp = Keypair.generate();
  try {
    localStorage.setItem(BURNER_STORAGE_KEY, JSON.stringify(Array.from(kp.secretKey)));
  } catch {
    // Ignore storage write errors in restricted contexts
  }
  return kp;
}

export function hasInjectedSolanaWallet(): boolean {
  const w = window as any;
  return Boolean(w?.solana?.isPhantom || w?.solflare?.isSolflare || w?.solana);
}

export async function connectInjectedWallet(): Promise<string> {
  const w = window as any;
  const provider = w?.solana || w?.solflare;
  if (!provider) throw new Error('No Phantom/Solflare wallet extension detected');
  const res = await provider.connect();
  const pk = res?.publicKey?.toBase58?.() || provider.publicKey?.toBase58?.();
  if (!pk) throw new Error('Wallet connection declined');
  return pk;
}

export async function signTransactionBase64(txBase64: string, wallet: ActiveWallet): Promise<string> {
  const bytes = base64ToUint8(txBase64);
  const tx = Transaction.from(bytes);

  if (wallet.mode === 'burner') {
    const kp = getOrCreateBurnerKeypair();
    tx.partialSign(kp);
    return uint8ToBase64(tx.serialize());
  }

  const w = window as any;
  const provider = w?.solana || w?.solflare;
  if (!provider?.signTransaction) throw new Error('Connected wallet cannot sign transactions');
  const signed = await provider.signTransaction(tx);
  return uint8ToBase64(signed.serialize());
}
