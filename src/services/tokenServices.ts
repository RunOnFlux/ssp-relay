import { Alchemy, Network } from 'alchemy-sdk';
import config from 'config';
import axios from 'axios';
import { sspRelayKeyHeaders } from '../lib/sspHosts';
import { fetchPublicJson } from '../lib/safeFetch';
import {
  decodeStringResult,
  decodeUint256Result,
  isValidAddress,
  selector,
} from '@runonflux/tron-multisig';
import { createTronClient } from './tronRpc';

interface TokenMetadata {
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  logo: string | null;
}

// Mainnet uses the SSP-branded proxy (the ssp-backends-proxy Worker holds the
// provider credential); devnet talks to Solana's public RPC directly, which is
// fine from a server IP. Kept as its own map because token metadata lookups
// are a separate concern from the paymaster's chain config in config/default.
/**
 * Headers for Solana RPC calls made from the relay.
 *
 * The branded proxy rate-limits unauthenticated callers PER CLIENT IP. That is
 * right for wallets (each user connects from their own device) but wrong here:
 * every token-metadata lookup for the whole fleet originates from the relay's
 * single egress IP, and a mint costs 2+ calls, so without this header token
 * imports would 429 almost immediately — a self-inflicted DoS. Same key the
 * paymaster's connections use (solPaymasterService.solanaConnectionConfig).
 *
 * The key is attached ONLY for SSP's own *.sspwallet.io hosts — never to
 * third-party RPCs such as api.devnet.solana.com (DEP-13) — and those calls
 * do not follow redirects.
 */
function solanaRpcRequestConfig(url: string) {
  const headers = sspRelayKeyHeaders(url);
  return Object.keys(headers).length
    ? { headers, maxRedirects: 0 }
    : { headers };
}

const SOLANA_RPC: Record<string, string> = {
  solDevnet: 'https://api.devnet.solana.com',
  solMainnet: 'https://node-solana.sspwallet.io',
};

// Returns decimals (from the mint account) plus optional name/symbol/logo
// from a Metaplex metadata account if one exists. SPL tokens without
// Metaplex metadata return null for name/symbol/logo.
async function getSolanaTokenMetadata(
  mintAddress: string,
  network: string,
): Promise<TokenMetadata> {
  const url = SOLANA_RPC[network];
  if (!url) throw new Error(`Unsupported Solana network: ${network}`);

  const mintResp = await axios.post<{
    result: {
      value: {
        data: {
          parsed: { info: { decimals: number; supply: string } };
        };
      } | null;
    };
  }>(
    url,
    {
      id: 1,
      jsonrpc: '2.0',
      method: 'getAccountInfo',
      params: [mintAddress, { encoding: 'jsonParsed' }],
    },
    solanaRpcRequestConfig(url),
  );
  const mintInfo = mintResp.data.result?.value?.data?.parsed?.info;
  if (!mintInfo) {
    throw new Error('Mint account not found');
  }
  const decimals = mintInfo.decimals;

  // 2. Try to fetch Metaplex metadata account for name/symbol. Optional —
  // tokens without on-chain metadata still return decimals.
  let name: string | null = null;
  let symbol: string | null = null;
  let logo: string | null = null;
  try {
    const meta = await fetchMetaplexMetadata(url, mintAddress);
    if (meta) {
      name = meta.name;
      symbol = meta.symbol;
      logo = meta.logo;
    }
  } catch {
    // Non-fatal — token simply has no metadata account.
  }

  return { name, symbol, decimals, logo };
}

const METAPLEX_PROGRAM_ID = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';

/**
 * The logo URL is relayed to wallets, which render it. Only pass through a
 * plain https URL of sane length (no javascript:, data:, http:, …).
 */
export function sanitizeLogoUrl(image: unknown): string | null {
  if (typeof image !== 'string' || image.length > 2048) return null;
  try {
    const parsed = new URL(image);
    return parsed.protocol === 'https:' ? image : null;
  } catch {
    return null;
  }
}

async function fetchMetaplexMetadata(
  rpcUrl: string,
  mintAddress: string,
): Promise<TokenMetadata | null> {
  const { PublicKey } = await import('@solana/web3.js');
  const mintPubkey = new PublicKey(mintAddress);
  const [metadataPda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from('metadata'),
      new PublicKey(METAPLEX_PROGRAM_ID).toBuffer(),
      mintPubkey.toBuffer(),
    ],
    new PublicKey(METAPLEX_PROGRAM_ID),
  );

  const resp = await axios.post<{
    result: {
      value: { data: [string, string] } | null;
    };
  }>(
    rpcUrl,
    {
      id: 1,
      jsonrpc: '2.0',
      method: 'getAccountInfo',
      params: [metadataPda.toBase58(), { encoding: 'base64' }],
    },
    solanaRpcRequestConfig(rpcUrl),
  );

  const accountData = resp.data.result?.value?.data;
  if (!accountData) return null;
  const raw = Buffer.from(accountData[0], 'base64');

  // Metaplex layout: 1 byte key + 32 update_authority + 32 mint, then
  // length-prefixed name/symbol/uri zero-padded to fixed widths.
  if (raw.length < 1 + 32 + 32 + 4) return null;
  let offset = 1 + 32 + 32;
  const readString = (): string => {
    const len = raw.readUInt32LE(offset);
    offset += 4;
    const str = raw.subarray(offset, offset + len).toString('utf8');
    offset += len;
    return str.replace(/\0+$/, '').trim();
  };
  const name = readString();
  const symbol = readString();
  const uri = readString();

  // Try to resolve image URL from the off-chain JSON pointed at by `uri`.
  // The uri is attacker-controlled (anyone can deploy a mint), so the fetch is
  // SSRF-hardened: https on 443 only, every resolved address must be public,
  // connection pinned to the checked address, no redirects, 5s, 256 KB.
  let logo: string | null = null;
  if (uri) {
    try {
      const offChain = await fetchPublicJson<{ image?: unknown }>(uri, {
        timeoutMs: 5000,
        maxBytes: 256 * 1024,
      });
      logo = sanitizeLogoUrl(offChain?.image);
    } catch {
      /* off-chain JSON unavailable or refused — return without logo */
    }
  }

  return { name: name || null, symbol: symbol || null, decimals: null, logo };
}

const TRC20_NAME = selector('name()');
const TRC20_SYMBOL = selector('symbol()');
const TRC20_DECIMALS = selector('decimals()');

/**
 * TRC-20 metadata straight from the contract through the branded full node
 * (constant calls, no TronGrid v1 dependency). Name/symbol are optional —
 * some tokens return bytes32 or nothing — but decimals must decode.
 */
async function getTronTokenMetadata(
  contractAddress: string,
  network: 'tron' | 'tronNile',
): Promise<TokenMetadata> {
  if (!isValidAddress(contractAddress)) {
    throw new Error('Invalid TRON contract address');
  }
  const client = createTronClient(network);
  const read = (data: Uint8Array) =>
    client.call({ owner: contractAddress, contract: contractAddress, data });
  const decimals = Number(decodeUint256Result(await read(TRC20_DECIMALS)));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error('TRC-20 decimals out of range');
  }
  const optionalString = async (data: Uint8Array): Promise<string | null> => {
    try {
      const v = decodeStringResult(await read(data)).trim();
      return v.length > 0 && v.length <= 64 ? v : null;
    } catch {
      return null;
    }
  };
  const [name, symbol] = await Promise.all([
    optionalString(TRC20_NAME),
    optionalString(TRC20_SYMBOL),
  ]);
  return { name, symbol, decimals, logo: null };
}

/**
 * Token metadata is immutable once a contract or mint exists, and
 * /v1/tokeninfo is public and unauthenticated: every miss costs a metered
 * provider call (Alchemy alchemy_getTokenMetadata, or Solana RPC reads). A
 * found token (non-null decimals) is cached per network and address; misses
 * and errors are not, so a token deployed later is still found.
 */
const TOKEN_METADATA_CACHE_MAX = 5000;
const TOKEN_METADATA_TTL_MS = 24 * 60 * 60 * 1000;
const tokenMetadataCache = new Map<string, { at: number; value: unknown }>();

function tokenMetadataCacheKey(contractAddress: string, network: string) {
  // EVM addresses are case-insensitive hex; Solana mints and TRON base58
  // contracts are case-sensitive (lowercasing them would let two different
  // addresses share one cache entry).
  const address =
    network.startsWith('sol') || network.startsWith('tron')
      ? contractAddress
      : contractAddress.toLowerCase();
  return `${network}:${address}`;
}

/** Tests only. */
export function clearTokenMetadataCache(): void {
  tokenMetadataCache.clear();
}

export async function getFromAlchemy(
  contractAddress: string,
  network: string,
  now: number = Date.now(),
) {
  const key = tokenMetadataCacheKey(contractAddress, network);
  const cached = tokenMetadataCache.get(key);
  if (cached && now - cached.at < TOKEN_METADATA_TTL_MS) {
    return cached.value;
  }
  const value = await fetchTokenMetadata(contractAddress, network);
  const decimals = (value as { decimals?: unknown } | null)?.decimals;
  if (decimals !== null && decimals !== undefined) {
    tokenMetadataCache.delete(key);
    tokenMetadataCache.set(key, { at: now, value });
    if (tokenMetadataCache.size > TOKEN_METADATA_CACHE_MAX) {
      const oldest = tokenMetadataCache.keys().next().value;
      if (oldest !== undefined) tokenMetadataCache.delete(oldest);
    }
  }
  return value;
}

async function fetchTokenMetadata(contractAddress: string, network: string) {
  if (network === 'solDevnet' || network === 'solMainnet') {
    return getSolanaTokenMetadata(contractAddress, network);
  }
  if (network === 'tron' || network === 'tronNile') {
    return getTronTokenMetadata(contractAddress, network);
  }

  let networkValue: Network;

  // need to add here if new network with tokens
  if (network == 'eth') {
    networkValue = Network.ETH_MAINNET;
  } else if (network === 'sepolia') {
    networkValue = Network.ETH_SEPOLIA;
  } else if (network === 'polygon') {
    networkValue = Network.MATIC_MAINNET;
  } else if (network === 'amoy') {
    networkValue = Network.MATIC_AMOY;
  } else if (network === 'base') {
    networkValue = Network.BASE_MAINNET;
  } else if (network === 'bsc') {
    networkValue = Network.BNB_MAINNET;
  } else if (network === 'avax') {
    networkValue = Network.AVAX_MAINNET;
  } else {
    throw new Error('Unsupported network');
  }

  const alchemy = new Alchemy({
    apiKey: `${config.keys.alchemy}`,
    network: networkValue,
  });

  const metadata = await alchemy.core.getTokenMetadata(contractAddress);
  return metadata;
}
