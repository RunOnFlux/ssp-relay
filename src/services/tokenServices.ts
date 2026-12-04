import { Alchemy, Network } from 'alchemy-sdk';
import config from 'config';
import axios from 'axios';
import { sspRelayKeyHeaders } from '../lib/sspHosts';
import { fetchPublicJson } from '../lib/safeFetch';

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

// XDC has no alchemy-sdk support, so ERC-20 metadata is fetched via raw
// JSON-RPC eth_call against the SSP-branded node proxy, same pattern as the
// Solana map above.
const XDC_RPC: Record<string, string> = {
  xdc: 'https://node-xdc.sspwallet.io',
};

// ERC-20 function selectors: name() / symbol() / decimals()
const ERC20_NAME_SELECTOR = '0x06fdde03';
const ERC20_SYMBOL_SELECTOR = '0x95d89b41';
const ERC20_DECIMALS_SELECTOR = '0x313ce567';

async function ethCall(
  rpcUrl: string,
  to: string,
  data: string,
): Promise<string | null> {
  const resp = await axios.post<{ result?: string }>(rpcUrl, {
    id: 1,
    jsonrpc: '2.0',
    method: 'eth_call',
    params: [{ to, data }, 'latest'],
  });
  const result = resp.data.result;
  if (!result || result === '0x') return null;
  return result;
}

// Decodes an eth_call result that is either a standard ABI-encoded dynamic
// string (offset + length + bytes) or a legacy bytes32 value.
function decodeAbiString(hex: string | null): string | null {
  if (!hex) return null;
  const raw = Buffer.from(hex.slice(2), 'hex');
  if (raw.length >= 64) {
    const offset = raw.readUInt32BE(28);
    if (offset + 32 <= raw.length) {
      const len = raw.readUInt32BE(offset + 28);
      if (offset + 32 + len <= raw.length) {
        const str = raw
          .subarray(offset + 32, offset + 32 + len)
          .toString('utf8')
          .replace(/\0+$/, '')
          .trim();
        return str || null;
      }
    }
  }
  // bytes32 fallback (older tokens return fixed-width strings)
  const str = raw.toString('utf8').replace(/\0+$/, '').trim();
  return str || null;
}

async function getXdcTokenMetadata(
  contractAddress: string,
  network: string,
): Promise<TokenMetadata> {
  const url = XDC_RPC[network];
  if (!url) throw new Error(`Unsupported XDC network: ${network}`);

  const decimalsHex = await ethCall(
    url,
    contractAddress,
    ERC20_DECIMALS_SELECTOR,
  );
  if (!decimalsHex) {
    throw new Error('Token contract not found');
  }
  const decimals = parseInt(decimalsHex, 16);
  if (Number.isNaN(decimals)) {
    throw new Error('Token contract not found');
  }

  // name/symbol are optional in the ERC-20 spec — non-fatal if absent.
  let name: string | null = null;
  let symbol: string | null = null;
  try {
    name = decodeAbiString(
      await ethCall(url, contractAddress, ERC20_NAME_SELECTOR),
    );
  } catch {
    // Non-fatal — token simply has no name.
  }
  try {
    symbol = decodeAbiString(
      await ethCall(url, contractAddress, ERC20_SYMBOL_SELECTOR),
    );
  } catch {
    // Non-fatal — token simply has no symbol.
  }

  return { name, symbol, decimals, logo: null };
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
  // EVM addresses are case-insensitive hex; Solana mints are case-sensitive.
  const address = network.startsWith('sol')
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

  if (network === 'xdc') {
    return getXdcTokenMetadata(contractAddress, network);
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
