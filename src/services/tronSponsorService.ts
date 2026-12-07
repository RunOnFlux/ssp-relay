/**
 * TRON sponsor: SSP's energy account pays for vault operations.
 *
 * Every sponsored Op is a call from one of SSP's relayer EOAs to the
 * SSPSponsor contract, which was deployed by the energy account S with
 * consume_user_resource_percent = 0. TRON bills the energy of the WHOLE call
 * tree (factory deploy, vault clone, token frames) to S's staked, delegated
 * or rented energy, INCLUDING REVERTS (spike T7). Relayers send with
 * fee_limit omitted (0), so they can never burn TRX for energy: the relayer
 * only risks its bandwidth. The vault pays SSP a fee inside the same signed
 * Op (D1), so a sponsored transaction must never cost more than it pays.
 *
 * This file is the only place that decides whether S pays for an Op. The
 * acceptance rule (TRON_WIRING_BRIEF.md "Sponsor acceptance rule") is
 * implemented in `acceptAndBroadcast`, in this order:
 *   structural validation → signatures assemble to the derived vault →
 *   digest dedupe → kill switch / deployment / relayers → fee recipient is
 *   the collector → fee token ∈ {TRX, USDT} → ≤ 16 calls → deadline window →
 *   vault paid history (proven or new) → failure circuit breakers
 *   (chain-wide energy budget of proven vaults, new-vault energy budget,
 *   per signing key, per client; persisted in Mongo) → per-vault lock (one
 *   acceptance at a time) → per-vault daily cap and on-chain failure limit
 *   → no same-nonce Op in flight, no earlier Op of the vault still outside
 *   a block → nonce unused on-chain → sponsor sanity → full simulation of
 *   sponsor.execute from the relayer (ret FAILED detected) → deadline
 *   outlasts the tx expiry → fee ≥ cost now (no markup) → energy ≤ quote ×
 *   1.25, ≤ 1.2M launch cap (≤ the lower new-vault cap, scaled by the
 *   threshold, until the vault has paid fees),
 *   ≤ origin_energy_limit → S has the energy, net of what other broadcasts
 *   committed (or a rental delivered it) → build (fee_limit omitted), sign,
 *   record, broadcast,
 *   compare txid → background confirmation from walletsolidity.
 *
 * All vault math (addresses, digests, ABI, protobuf) is the SDK's.
 * Keys are never logged; only relayer ADDRESSES are.
 */
import config from 'config';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import type { Collection, Document } from 'mongodb';
import {
  MAX_CALLS,
  MAX_SIGNERS,
  NETWORKS,
  TRX_FEE_TOKEN,
  ZERO_ADDRESS,
  assembleSignatures,
  buildConfig,
  buildExecuteTransaction,
  buildOp,
  bytesToHex,
  decodeBoolResult,
  decodeSelfCall,
  decodeTrc20Transfer,
  deriveVault,
  encodeSponsorExecute,
  encodeIsRelayer,
  encodeTrc20BalanceOf,
  encodeTrc20Transfer,
  getNetwork,
  hexToBytes,
  isNonceSetInWord,
  isStakingSelfCall,
  isTronMultisigError,
  isValidAddress,
  localSigner,
  nonceBitPosition,
  opDigest,
  opFromJson,
  packSigners,
  recoverSigner,
  serializeTransaction,
  signTransaction,
  toHex20,
  trxFee,
  unpackSignatures,
  validateOpForVault,
  txidHex,
  type Call,
  type LocalSigner,
  type NetworkConfig,
  type Op,
  type VaultConfig,
} from '@runonflux/tron-multisig';
import {
  simulationFailure,
  type TronHttpClient,
} from '@runonflux/tron-multisig/rpc';
import log from '../lib/log';
import serviceHelper from './serviceHelper';
import ratesService from './ratesService';
import { tokens as tokenLists } from './tokens';
import {
  createTronClient,
  tronChainConfig,
  tronSlot,
  type TronChainConfig,
} from './tronRpc';
import {
  CEILING_TRX_SUN,
  CEILING_USDT_UNITS,
  DEFAULT_MARKUP,
  ENERGY,
  baseEnergy,
  executeBandwidthBytes,
  isSaneTrxRate,
  isTrxToken,
  minimumFee,
  priceFee,
  signedTxBandwidthBytes,
  validateMarkup,
  type UsdRates,
} from './tronSponsorPricing';
import {
  CATFEE_MAX_QUANTITY,
  CATFEE_MIN_QUANTITY,
  rentalMaxPerHourFromEnv,
  rentalProviderFromEnv,
  type EnergyRentalProvider,
} from './tronEnergyRental';
import {
  TRON_CHAINS,
  isTronChain,
  type TronBroadcastRequest,
  type TronChain,
  type TronQuote,
  type TronQuoteRequest,
  type TronRefusalKind,
  type TronSponsorContext,
  type TronSponsorDisabledReason,
} from '../types/tron';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Consumer default deadline (wallet default, contract §5.5). */
export const CONSUMER_DEFAULT_DEADLINE_S = 30n * 60n;
/** Consumer maximum (the key refuses more than 2 h). */
export const CONSUMER_MAX_DEADLINE_S = 2n * 3600n;
/** Acceptance window: enterprise proposals expire in ≤ 30 days; 31 with slack. */
export const MAX_DEADLINE_WINDOW_S = 31n * 86400n;
/**
 * An Op whose deadline passes before the transaction is in a block reverts
 * `Expired` and S still pays the energy. Transactions expire 60 s after their
 * reference block, so demand at least that much deadline left.
 */
export const MIN_DEADLINE_MARGIN_S = 60n;
/** Launch cap (plan §8.2): no single sponsored transaction above this. */
export const MAX_SPONSORED_ENERGY = 1_200_000n;
/**
 * Simulated-energy cap for a vault that has not yet PAID
 * `DEFAULT_NEW_VAULT_PAID_OPS` sponsored fees (TRX-1): vaults and signers
 * are free, so a fresh attacker vault must not be able to put S's whole
 * 1.2M launch cap at stake in a simulation/execution race. The 2026-10 review
 * suggested ~150k, but the mainnet first use of an ordinary consumer vault
 * already needs more (ENERGY.md: clone deploy + cold nonce word + one USDT
 * transfer + TRX fee = 171,703; ~238k to a new USDT holder; ~305k when the
 * fee is paid in USDT), so 150k would refuse the main consumer flow. 350k
 * admits one transfer of any kind on first use of a 2-of-2 vault and keeps a
 * fresh 2-of-2 vault at ≤ 1.25 × 350k ≈ 437k energy per failed race (vs
 * 1.25M before). Larger thresholds get the measured cost of their extra
 * signatures on top (newVaultEnergyCap).
 * Configurable: tron.newVaultMaxSponsoredEnergy / TRON_NEW_VAULT_MAX_ENERGY.
 */
export const DEFAULT_NEW_VAULT_MAX_SPONSORED_ENERGY = 350_000;
/** Paid sponsored Ops after which a vault gets the full launch cap. */
export const DEFAULT_NEW_VAULT_PAID_OPS = 3;
/**
 * The new-vault cap above is sized for a 2-of-2 vault. Every further
 * signature the vault verifies costs real, deterministic energy (ecrecover,
 * the signer-membership loop and a longer config to hash), so a large
 * enterprise vault's ordinary first send would otherwise be refused: a
 * 20-of-40 first USDT-fee send to a new USDT holder needs ≈ 382k
 * (305k + 77k of signatures). The cap therefore grows by this much per
 * signature above 2 — the pricing model's measured PER_EXTRA_SIGNATURE
 * (4,650). ENERGY.md (java-tron 4.8.2.3) measures ≈ 4,300 per extra
 * signature at 20-of-40 (2-of-2 → 20-of-40 USDT send: +77,397 over 18
 * signatures, including the 38 extra config slots) and ≈ 3,800–3,950 per
 * signature alone, so the allowance is within ~10–20 % of what the
 * signatures actually burn: a fresh vault gains essentially no extra
 * non-signature energy by choosing a large threshold (keys are free, but
 * every allowed unit is spent verifying them). Applied the same on the
 * public route and the enterprise hook; consumer vaults are always 2-of-2
 * and keep exactly the base cap.
 */
export const NEW_VAULT_ENERGY_PER_EXTRA_SIGNATURE: bigint =
  ENERGY.PER_EXTRA_SIGNATURE;

/**
 * Simulated-energy cap for a vault without paid sponsored history (TRX-1),
 * scaled by the number of signatures it verifies: `base` (the configured
 * newVaultMaxSponsoredEnergy) + 4,650 × max(0, threshold − 2), never above
 * the 1.2M launch cap. 2-of-2: 350k; 20-of-40: 433,700; 40-of-40: 526,700.
 */
export function newVaultEnergyCap(base: bigint, threshold: number): bigint {
  const extra =
    Number.isSafeInteger(threshold) && threshold > 2
      ? BigInt(threshold - 2)
      : 0n;
  const cap = base + extra * NEW_VAULT_ENERGY_PER_EXTRA_SIGNATURE;
  return cap < MAX_SPONSORED_ENERGY ? cap : MAX_SPONSORED_ENERGY;
}

/**
 * Energy cap for the sponsor's vault call: the simulated energy of the whole
 * transaction (a superset of the vault call) + 25%, never above `ceiling`
 * (the launch cap; for an unproven vault 1.25 × its lower cap).
 */
export function broadcastEnergyCap(
  simulatedEnergy: bigint,
  ceiling: bigint = MAX_SPONSORED_ENERGY,
): bigint {
  const cap = (simulatedEnergy * 5n + 3n) / 4n;
  return cap < ceiling ? cap : ceiling;
}
/** Simulated energy may exceed the quoted estimate by at most 25 %. */
export const QUOTE_TOLERANCE_NUM = 5n;
export const QUOTE_TOLERANCE_DEN = 4n;
/** "keep a little TRX": TRX is the default fee token only above fee + 1 TRX. */
export const TRX_FEE_BUFFER_SUN = 1_000_000n;
/** Active relay-picked reservations per vault; the oldest is evicted beyond. */
export const MAX_ACTIVE_RESERVATIONS_PER_VAULT = 32;
/** 64 words × 256 = the first 16,384 nonces. */
export const MAX_NONCE_WORDS_SCANNED = 64n;
/**
 * Sponsored Ops per vault that may be broadcast but not yet in a block. Every
 * Op is simulated against the head state, so a second Op admitted before the
 * first is in a block can collide with it (same funds, same nonce) and revert
 * on S's energy. 1 = strictly one at a time until the previous one lands.
 */
export const MAX_IN_FLIGHT_PER_VAULT = 1;
/** A 'broadcast' record older than this no longer counts as in flight. */
const IN_FLIGHT_WINDOW_MS = 5 * 60 * 1000;
/**
 * A transaction not in a block this long after it was built can never be
 * included (it expires 60 s after its reference block): it stops holding the
 * vault's in-flight slot. The extra minute absorbs relay↔chain clock skew.
 */
const PENDING_INCLUSION_WINDOW_MS = 2 * 60 * 1000;
/**
 * On-chain failures (receipts, not refusals) per vault per rolling 24 h after
 * which the vault is no longer sponsored. S pays for every one of them, and
 * the vault's owner can always force one (e.g. a self-paid Op that spends the
 * fee balance while the sponsored Op is in flight). 2 still lets one retry
 * through (an enterprise proposal is retried with the same signatures).
 */
export const MAX_ONCHAIN_FAILURES_PER_VAULT_PER_DAY = 2;
/**
 * Vaults are free, so the per-vault limit alone lets one attacker race
 * failure after failure from fresh vaults (TRX-1). The same failures are
 * also counted per signing key that actually signed the failed Op (never a
 * key merely LISTED in a config: anyone can list a victim's key in a 1-of-2
 * vault) and per client (hashed IP).
 */
export const MAX_ONCHAIN_FAILURES_PER_SIGNER_PER_DAY = 2;
export const MAX_ONCHAIN_FAILURES_PER_CLIENT_PER_DAY = 3;
/**
 * Default chain-wide budget: energy S may burn per rolling hour on failed Ops
 * of PROVEN vaults (see the two failure pools in assertFailureBudget).
 */
export const DEFAULT_MAX_FAILED_ENERGY_PER_HOUR = 2_500_000;
/**
 * Default budget of the NEW-VAULT failure pool: energy S may burn per
 * rolling hour on failed Ops of vaults that had not yet paid
 * `newVaultPaidOps` sponsored fees when the Op was accepted. Exhausting it
 * pauses sponsorship for unproven vaults only; proven vaults keep being
 * sponsored. ≈ 3–4 failed races of fresh vaults (each ≤ 1.25 × the
 * new-vault cap, ≈ 437k for 2-of-2).
 */
export const DEFAULT_MAX_NEW_VAULT_FAILED_ENERGY_PER_HOUR = 1_500_000;
/**
 * The chain-wide breaker trips only when the failures in its pool come from
 * at least this many distinct vaults. One vault is already bounded by its
 * own limit (MAX_ONCHAIN_FAILURES_PER_VAULT_PER_DAY failures of ≤ 1.2M each
 * per 24 h), so one or two misbehaving vaults never stop everyone's
 * sponsorship; a systemic failure (a contract, node or pricing bug) shows up
 * across many vaults and still trips it.
 */
export const MIN_VAULTS_FOR_CHAIN_BREAKER = 3;
const MAX_PRIOR_FAILURES_KEPT = 20;
/**
 * How long energy committed to a broadcast is held against S's available
 * energy: until the transaction is surely in a block the node has seen.
 */
const COMMITTED_ENERGY_WINDOW_MS = 15_000;
/**
 * Breaker state lives in the reservations collection (TTL on expiresAt,
 * unique chain+vault+nonce), so it survives restarts and is shared by every
 * relay process. These `vault` values are never TRON addresses, so they can
 * never collide with a real reservation or the vault lock.
 */
const FAILURE_EVENT_VAULT = '#failure';
const COMMITTED_ENERGY_VAULT = '#committed';
/** Failure events are kept (and counted) for the longest window: 24 h. */
const FAILURE_EVENT_TTL_MS = 86_400_000;
/** More failure events than this in 24 h: something is badly wrong — refuse. */
const MAX_FAILURE_EVENTS_READ = 10_000;
const IN_FLIGHT_BUSY = 'TRON sponsor temporarily busy';
/** Concurrent commitments that only collided with each other retry this often. */
const COMMIT_RETRIES = 3;
/** Per-vault acceptance lock (a document in the reservations collection). */
const VAULT_LOCK_NONCE = 'broadcast-lock';
/** How long a crashed lock holder can block a vault's broadcasts. */
const VAULT_LOCK_TTL_MS = 3 * 60 * 1000;
/** Wall-clock bound of one acceptance (well inside the lock TTL). */
const MAX_ACCEPTANCE_MS = 90_000;
const VAULT_LOCK_POLL_MS = 100;
const VAULT_LOCK_POLLS = 60;
const MAX_RELAYERS = 16;
const MAX_OP_JSON_BYTES = 64 * 1024;
const SPONSOR_META_TTL_MS = 5 * 60 * 1000;
/** Extra polls (doubling pause, ≤ 60 s) while a receipt cannot be read. */
const DEFAULT_UNKNOWN_ATTEMPTS = 40;
/**
 * Node reads per minute the public quote route may spend (per process). The
 * relay's whole TRON budget at the proxy Worker is 900/min (TRON_RL_RELAY):
 * half of it stays free for broadcast simulations and receipt polling however
 * hard the unauthenticated quote route is hit.
 */
export const DEFAULT_QUOTE_NODE_READS_PER_MINUTE = 450;
const TX_EXPIRATION_MS = 60_000n;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * A deliberate refusal (bad input, acceptance rule, sponsor unavailable). The
 * message is safe to return to the caller; nothing secret goes into it.
 */
export class TronSponsorRefusal extends Error {
  /**
   * What the caller should do (TRON_FIX_SPEC §4): `defer` = transient, try
   * again later; `requote` = the fee / Op is no longer valid, build a new
   * one; `fail` = permanent for this Op.
   */
  readonly refusal: TronRefusalKind;

  constructor(message: string, refusal: TronRefusalKind = 'fail') {
    super(message);
    this.name = 'TronSponsorRefusal';
    this.refusal = refusal;
  }
}

function refuse(message: string, refusal: TronRefusalKind = 'fail'): never {
  throw new TronSponsorRefusal(message, refusal);
}

/** `refusal` of any error a sponsor call threw (non-refusals are transient). */
export function refusalKindOf(e: unknown): TronRefusalKind {
  if (e instanceof TronSponsorRefusal) return e.refusal;
  const k = (e as { refusal?: unknown } | null)?.refusal;
  return k === 'defer' || k === 'requote' || k === 'fail' ? k : 'defer';
}

function isDuplicateKeyError(e: unknown): boolean {
  return (
    !!e && typeof e === 'object' && (e as { code?: unknown }).code === 11000
  );
}

// ---------------------------------------------------------------------------
// Network resolution (the override rule)
// ---------------------------------------------------------------------------

type DeploymentField =
  'factory' | 'implementation' | 'sponsor' | 'feeCollector';
const DEPLOYMENT_FIELDS: DeploymentField[] = [
  'factory',
  'implementation',
  'sponsor',
  'feeCollector',
];

/**
 * The SDK network for a chain, with config overrides applied under the rule
 * from the brief: an override may only fill a value the pinned SDK table has
 * as null; an override that differs from a pinned value throws (startup
 * calls this through assertTronConfig, so the relay refuses to boot).
 */
export function resolveTronNetwork(
  chain: TronChain,
  overrides: Partial<TronChainConfig> = tronChainConfig(chain),
  // The SDK table; a parameter only so tests can exercise a pinned value
  // (every deployment field is still null in the SDK today).
  pinned: NetworkConfig = NETWORKS[tronSlot(chain)],
): NetworkConfig {
  const merged: Record<DeploymentField, string | null> = {
    factory: pinned.factory,
    implementation: pinned.implementation,
    sponsor: pinned.sponsor,
    feeCollector: pinned.feeCollector,
  };
  for (const field of DEPLOYMENT_FIELDS) {
    const raw = overrides?.[field];
    if (raw === undefined || raw === null || raw === '') continue;
    if (typeof raw !== 'string' || !isValidAddress(raw)) {
      throw new Error(
        `config tron.${tronSlot(chain)}.${field} is not a valid TRON address`,
      );
    }
    const pinnedValue = pinned[field];
    if (pinnedValue !== null && pinnedValue !== raw) {
      throw new Error(
        `config tron.${tronSlot(chain)}.${field} (${raw}) conflicts with the SDK's pinned ${pinnedValue}; remove the override`,
      );
    }
    merged[field] = raw;
  }
  return getNetwork({
    name: pinned.name,
    chainId: pinned.chainId,
    usdt: pinned.usdt,
    ...merged,
  });
}

function isDeploymentComplete(n: NetworkConfig): boolean {
  return (
    n.factory !== null &&
    n.implementation !== null &&
    n.sponsor !== null &&
    n.feeCollector !== null &&
    n.usdt !== null
  );
}

// ---------------------------------------------------------------------------
// Relayer keys
// ---------------------------------------------------------------------------

export interface Relayer {
  readonly address: string;
  readonly signer: LocalSigner;
}

export type RelayerSource = 'env' | 'file' | 'generated' | 'none';

export function relayerEnvVar(chain: TronChain): string {
  return `SSP_TRON_${tronSlot(chain).toUpperCase()}_RELAYER_KEYS`;
}

export function relayerFilePath(chain: TronChain): string {
  return path.join(
    os.homedir(),
    '.config',
    'ssp-relay',
    `tron-relayers-${tronSlot(chain)}.txt`,
  );
}

/**
 * Parse a comma / whitespace separated list of 32-byte hex private keys
 * (optional 0x). Errors name the key's POSITION only, never its content.
 */
export function parseRelayerKeys(raw: string, label: string): Relayer[] {
  const parts = raw
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length > MAX_RELAYERS) {
    throw new Error(`${label}: at most ${MAX_RELAYERS} relayer keys`);
  }
  const out: Relayer[] = [];
  const seen = new Set<string>();
  parts.forEach((part, i) => {
    const hex = part.startsWith('0x') ? part.slice(2) : part;
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      throw new Error(`${label}: relayer key #${i + 1} is not 32-byte hex`);
    }
    let signer: LocalSigner;
    try {
      signer = localSigner(hexToBytes(hex.toLowerCase()));
    } catch {
      throw new Error(
        `${label}: relayer key #${i + 1} is not a valid secp256k1 key`,
      );
    }
    if (seen.has(signer.address)) return;
    seen.add(signer.address);
    out.push({ address: signer.address, signer });
  });
  return out;
}

/**
 * env var → file → (Nile only) auto-generate. Mainnet NEVER auto-generates:
 * a relayer must be allow-listed on the sponsor (setRelayer) and funded, so
 * mainnet relayers are always a deliberate operator action.
 */
export function resolveRelayers(
  chain: TronChain,
  env: NodeJS.ProcessEnv = process.env,
): { relayers: Relayer[]; source: RelayerSource } {
  const envVar = relayerEnvVar(chain);
  const fromEnv = env[envVar];
  if (fromEnv && fromEnv.trim().length > 0) {
    return { relayers: parseRelayerKeys(fromEnv, envVar), source: 'env' };
  }
  const file = relayerFilePath(chain);
  if (fs.existsSync(file)) {
    const relayers = parseRelayerKeys(fs.readFileSync(file, 'utf8'), file);
    if (relayers.length > 0) return { relayers, source: 'file' };
  }
  if (chain === 'tronNile') {
    let key: Uint8Array | null = null;
    let signer: LocalSigner | null = null;
    while (signer === null) {
      const raw = randomBytes(32);
      key = new Uint8Array(raw);
      raw.fill(0);
      try {
        signer = localSigner(key);
      } catch {
        signer = null; // out-of-range scalar (≈2^-128); draw again
      }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // `mode` only applies when the file is created: an existing (empty) file
    // keeps its permissions, so tighten them before the key goes in.
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, `${bytesToHex(key!)}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    key!.fill(0);
    return {
      relayers: [{ address: signer.address, signer }],
      source: 'generated',
    };
  }
  return { relayers: [], source: 'none' };
}

export function isKillSwitchOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.TRON_SPONSOR_ENABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function configuredEnergyPriceSun(
  env: NodeJS.ProcessEnv = process.env,
): bigint {
  const raw =
    env.TRON_ENERGY_PRICE_SUN ??
    (config.has('tron.energyPriceSun')
      ? String(config.get<number>('tron.energyPriceSun'))
      : '45');
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1000) {
    throw new Error(
      'tron.energyPriceSun / TRON_ENERGY_PRICE_SUN must be an integer in [1, 1000]',
    );
  }
  return BigInt(n);
}

function configuredMarkup(): number {
  return config.has('tron.markup')
    ? validateMarkup(config.get<number>('tron.markup'))
    : DEFAULT_MARKUP;
}

function configuredDailyCap(): number {
  const n = config.has('tron.maxOpsPerVaultPerDay')
    ? Number(config.get<number>('tron.maxOpsPerVaultPerDay'))
    : 50;
  return Number.isInteger(n) && n >= 0 ? n : 50;
}

/**
 * The part of node-config the setting parsers read. Injectable because
 * node-config freezes its object on first use, so tests cannot stub it.
 */
export interface TronConfigSource {
  has(key: string): boolean;
  get<T>(key: string): T;
}

/**
 * TRON_NEW_VAULT_MAX_ENERGY / tron.newVaultMaxSponsoredEnergy (config/default.ts):
 * the simulated energy cap for a vault without paid sponsored history (see
 * DEFAULT_NEW_VAULT_MAX_SPONSORED_ENERGY). An integer in [50,000, 1,200,000];
 * the env var wins over the config value.
 */
export function configuredNewVaultMaxEnergy(
  env: NodeJS.ProcessEnv = process.env,
  cfg: TronConfigSource = config,
): bigint {
  const raw =
    env.TRON_NEW_VAULT_MAX_ENERGY ??
    (cfg.has('tron.newVaultMaxSponsoredEnergy')
      ? String(cfg.get<number>('tron.newVaultMaxSponsoredEnergy'))
      : String(DEFAULT_NEW_VAULT_MAX_SPONSORED_ENERGY));
  const n = /^[0-9]{1,9}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (
    !Number.isSafeInteger(n) ||
    n < 50_000 ||
    n > Number(MAX_SPONSORED_ENERGY)
  ) {
    throw new Error(
      `tron.newVaultMaxSponsoredEnergy / TRON_NEW_VAULT_MAX_ENERGY must be an integer in [50000, ${MAX_SPONSORED_ENERGY}]`,
    );
  }
  return BigInt(n);
}

/**
 * TRON_NEW_VAULT_PAID_OPS / tron.newVaultPaidOps (config/default.ts):
 * confirmed, fee-paying sponsored Ops after which a vault gets the full
 * launch cap. An integer in [0, 1000]; 0 disables the new-vault cap. The env
 * var wins over the config value.
 */
export function configuredNewVaultPaidOps(
  env: NodeJS.ProcessEnv = process.env,
  cfg: TronConfigSource = config,
): number {
  const raw =
    env.TRON_NEW_VAULT_PAID_OPS ??
    (cfg.has('tron.newVaultPaidOps')
      ? String(cfg.get<number>('tron.newVaultPaidOps'))
      : String(DEFAULT_NEW_VAULT_PAID_OPS));
  const n = /^[0-9]{1,4}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n < 0 || n > 1000) {
    throw new Error(
      'tron.newVaultPaidOps / TRON_NEW_VAULT_PAID_OPS must be an integer in [0, 1000]',
    );
  }
  return n;
}

/**
 * TRON_MAX_NEW_VAULT_FAILED_ENERGY_PER_HOUR /
 * tron.maxNewVaultFailedEnergyPerHour (config/default.ts): the hourly budget
 * of the new-vault failure pool (DEFAULT_MAX_NEW_VAULT_FAILED_ENERGY_PER_HOUR).
 * An integer in [0, 100,000,000]; 0 = no separate pool, so failures of
 * unproven vaults count toward the chain-wide breaker instead. The env var
 * wins over the config value; an out-of-range value stops the relay.
 */
export function configuredMaxNewVaultFailedEnergyPerHour(
  env: NodeJS.ProcessEnv = process.env,
  cfg: TronConfigSource = config,
): number {
  const raw =
    env.TRON_MAX_NEW_VAULT_FAILED_ENERGY_PER_HOUR ??
    (cfg.has('tron.maxNewVaultFailedEnergyPerHour')
      ? String(cfg.get<number>('tron.maxNewVaultFailedEnergyPerHour'))
      : String(DEFAULT_MAX_NEW_VAULT_FAILED_ENERGY_PER_HOUR));
  const n = /^[0-9]{1,9}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n < 0 || n > 100_000_000) {
    throw new Error(
      'tron.maxNewVaultFailedEnergyPerHour / TRON_MAX_NEW_VAULT_FAILED_ENERGY_PER_HOUR must be an integer in [0, 100000000]',
    );
  }
  return n;
}

function configuredMaxFailedEnergyPerHour(): number {
  const n = config.has('tron.maxFailedEnergyPerHour')
    ? Number(config.get<number>('tron.maxFailedEnergyPerHour'))
    : DEFAULT_MAX_FAILED_ENERGY_PER_HOUR;
  return Number.isSafeInteger(n) && n >= 0
    ? n
    : DEFAULT_MAX_FAILED_ENERGY_PER_HOUR;
}

// ---------------------------------------------------------------------------
// Runtime (everything a request needs; injectable for tests)
// ---------------------------------------------------------------------------

interface SponsorMeta {
  origin: string;
  originEnergyLimit: bigint;
  consumeUserResourcePercent: bigint;
}

export interface TronCollections {
  ops: Collection<Document>;
  reservations: Collection<Document>;
}

export interface TronRuntime {
  chain: TronChain;
  network: NetworkConfig;
  client: TronHttpClient;
  relayers: Relayer[];
  relayerSource: RelayerSource;
  relayerError: string | null;
  energyPriceSun: bigint;
  defaultMarkup: number;
  maxOpsPerVaultPerDay: number;
  /**
   * Chain-wide circuit breaker: once failed sponsored transactions of PROVEN
   * vaults (from ≥ MIN_VAULTS_FOR_CHAIN_BREAKER distinct vaults) burned this
   * much of S's energy in the rolling hour, the chain refuses new broadcasts
   * until the window rolls. 0 disables it. The failures themselves are
   * persisted (see recordOnchainFailure), so every relay process shares one
   * budget.
   */
  maxFailedEnergyPerHour: number;
  /**
   * New-vault failure pool: failures of vaults that were unproven when their
   * Op was accepted burn this budget instead; exhausting it pauses only
   * unproven vaults. 0 = no separate pool (they count chain-wide).
   */
  maxNewVaultFailedEnergyPerHour: number;
  /** Simulated-energy cap for a vault without paid sponsored history. */
  newVaultMaxSponsoredEnergy: bigint;
  /** Paid sponsored Ops that lift the new-vault cap (0 = no new-vault cap). */
  newVaultPaidOps: number;
  rental: EnergyRentalProvider | null;
  killSwitchOn: () => boolean;
  collections: () => Promise<TronCollections>;
  rates: () => UsdRates;
  nowMs: () => number;
  sleep: (ms: number) => Promise<void>;
  /**
   * Receipt polling: `attempts` polls every `intervalMs`, then (outcome still
   * unknown) up to `unknownAttempts` more with a doubling pause capped at
   * `maxIntervalMs` before the outcome is recorded as unknown.
   */
  confirm: {
    intervalMs: number;
    attempts: number;
    unknownAttempts?: number;
    maxIntervalMs?: number;
  };
  rrIndex: number;
  sponsorMeta: { at: number; meta: SponsorMeta } | null;
  /** Rentals per rolling hour, persisted (shared by processes, restarts). */
  rentalMaxPerHour?: number;
  /** Node reads the PUBLIC quote route may spend per minute (0 = no bound). */
  quoteNodeReadsPerMinute?: number;
  /**
   * Reads the dashboard pause switch (tron_sponsor_control, TRON_FIX_SPEC
   * §3). Omitted = never paused (tests); throws on a read error.
   */
  readControl?: () => Promise<{ paused: boolean; reason: string } | null>;
  /** Last pause state read (≤ CONTROL_CACHE_MS old when used). */
  controlCache?: { at: number; paused: boolean; reason: string } | null;
}

async function defaultCollections(): Promise<TronCollections> {
  const db = await serviceHelper.databaseConnection();
  const database = db.db(config.database.database);
  return {
    ops: database.collection(config.collections.tronSponsorOps),
    reservations: database.collection(config.collections.tronNonceReservations),
  };
}

/**
 * A TRX/USD rate older than this never prices a USDT fee: the feed refreshes
 * every 5 minutes and keeps its last value when a fetch fails, so without a
 * bound a dead feed would price USDT fees from an arbitrarily old rate.
 */
export const MAX_RATE_AGE_MS = 30 * 60 * 1000;

/**
 * The sponsor's view of the rate feed. `fetchedAtMs` is when the crypto rates
 * were last fetched successfully (null = never): a stale or never-fetched
 * feed gives `trxUsd: null`, which makes USDT fees unavailable (TRX only).
 */
export function ratesFromFeed(
  crypto: Record<string, unknown>,
  fetchedAtMs: number | null,
  nowMs: number,
): UsdRates {
  const fresh =
    typeof fetchedAtMs === 'number' &&
    Number.isFinite(fetchedAtMs) &&
    nowMs - fetchedAtMs <= MAX_RATE_AGE_MS;
  const trx = crypto.trx;
  const usdt = crypto.usdt;
  return {
    trxUsd: fresh && isSaneTrxRate(trx) ? trx : null,
    usdtUsd: fresh && typeof usdt === 'number' ? usdt : 1,
  };
}

function defaultRates(): UsdRates {
  return ratesFromFeed(
    (ratesService.getRates().crypto ?? {}) as Record<string, unknown>,
    ratesService.cryptoRatesFetchedAt(),
    Date.now(),
  );
}

async function defaultReadControl(
  chain: TronChain,
): Promise<{ paused: boolean; reason: string } | null> {
  const db = await serviceHelper.databaseConnection();
  const doc = (await db
    .db(config.database.database)
    .collection(config.collections.tronSponsorControl)
    .findOne({ _id: chain })) as { paused?: unknown; reason?: unknown } | null;
  if (!doc) return null;
  return {
    paused: doc.paused === true,
    reason: typeof doc.reason === 'string' ? doc.reason : '',
  };
}

function configuredNonNegativeInt(key: string, fallback: number): number {
  const n = config.has(key) ? Number(config.get<number>(key)) : fallback;
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function buildRuntime(chain: TronChain): TronRuntime {
  const network = resolveTronNetwork(chain);
  let relayers: Relayer[] = [];
  let relayerSource: RelayerSource = 'none';
  let relayerError: string | null = null;
  try {
    ({ relayers, source: relayerSource } = resolveRelayers(chain));
  } catch (e) {
    // Fail closed without taking the rest of the relay down: the chain is
    // simply not sponsored until the keys are fixed.
    relayerError = (e as Error).message;
    log.error(`[tronSponsor] ${chain}: relayer keys rejected: ${relayerError}`);
  }
  return {
    chain,
    network,
    client: createTronClient(chain),
    relayers,
    relayerSource,
    relayerError,
    energyPriceSun: configuredEnergyPriceSun(),
    defaultMarkup: configuredMarkup(),
    maxOpsPerVaultPerDay: configuredDailyCap(),
    maxFailedEnergyPerHour: configuredMaxFailedEnergyPerHour(),
    maxNewVaultFailedEnergyPerHour: configuredMaxNewVaultFailedEnergyPerHour(),
    newVaultMaxSponsoredEnergy: configuredNewVaultMaxEnergy(),
    newVaultPaidOps: configuredNewVaultPaidOps(),
    rental: rentalProviderFromEnv(chain),
    killSwitchOn: () => isKillSwitchOn(),
    collections: defaultCollections,
    rates: defaultRates,
    nowMs: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    confirm: {
      intervalMs: 3_000,
      attempts: 80,
      unknownAttempts: DEFAULT_UNKNOWN_ATTEMPTS,
      maxIntervalMs: 60_000,
    },
    rrIndex: 0,
    sponsorMeta: null,
    rentalMaxPerHour: rentalMaxPerHourFromEnv(),
    quoteNodeReadsPerMinute: configuredNonNegativeInt(
      'tron.quoteNodeReadsPerMinute',
      DEFAULT_QUOTE_NODE_READS_PER_MINUTE,
    ),
    readControl: () => defaultReadControl(chain),
    controlCache: null,
  };
}

const runtimes: Partial<Record<TronChain, TronRuntime>> = {};

export function getRuntime(chain: TronChain): TronRuntime {
  if (!isTronChain(chain)) refuse('Invalid or unsupported TRON chain');
  if (!runtimes[chain]) runtimes[chain] = buildRuntime(chain);
  return runtimes[chain]!;
}

/** Tests only: install (or clear) a runtime for a chain. */
export function __setRuntimeForTests(
  chain: TronChain,
  rt: TronRuntime | null,
): void {
  if (rt === null) delete runtimes[chain];
  else runtimes[chain] = rt;
}

// The sponsor's locks ARE its unique Mongo indexes (digest dedupe, the
// per-vault lock, nonce reservations, idempotent failure events). If they
// could not be created, every "duplicate key" the code relies on silently
// never happens, so sponsoring is refused on every chain (fail closed).
let indexFailure: string | null = null;

/** Called by databaseIndexCreationService: null = indexes are in place. */
export function setTronIndexFailure(reason: string | null): void {
  indexFailure = reason;
}

/**
 * Create the sponsor's indexes. Never throws: a failure is logged and turns
 * sponsoring off (setTronIndexFailure) instead of running without locks.
 */
export async function ensureTronIndexes(database: {
  collection(name: string): {
    createIndex(keys: Document, options?: Document): Promise<unknown>;
  };
}): Promise<boolean> {
  try {
    const tronOps = database.collection(config.collections.tronSponsorOps);
    // Audit data: NO TTL. The unique digest index is also the broadcast
    // dedupe lock (one sponsored transaction per signed Op).
    await tronOps.createIndex({ digest: 1 }, { unique: true });
    await tronOps.createIndex({ vault: 1, createdAt: -1 });
    await tronOps.createIndex({ status: 1 });
    // The dashboard lists and aggregates per chain by time.
    await tronOps.createIndex({ chain: 1, createdAt: -1 });
    const tronReservations = database.collection(
      config.collections.tronNonceReservations,
    );
    // Quote nonce reservations live until the quoted Op's deadline.
    await tronReservations.createIndex(
      { expiresAt: 1 },
      { expireAfterSeconds: 0 },
    );
    await tronReservations.createIndex(
      { chain: 1, vault: 1, nonce: 1 },
      { unique: true },
    );
    setTronIndexFailure(null);
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.error(
      `[tronSponsor] could not create the sponsor's Mongo indexes; TRON sponsoring is DISABLED until the relay restarts with them in place: ${reason}`,
    );
    setTronIndexFailure(reason);
    return false;
  }
}

/** The static reason sponsoring is off (not the pause switch), or null. */
function staticDisabledReason(
  rt: TronRuntime,
): Exclude<TronSponsorDisabledReason, 'paused'> | null {
  if (!rt.killSwitchOn()) return 'env';
  if (!isDeploymentComplete(rt.network)) return 'not_deployed';
  if (rt.relayers.length === 0) return 'no_relayer_keys';
  if (indexFailure !== null) return 'db_indexes';
  return null;
}

/** Why the sponsor is off on this chain, or null when it is on. */
export function unavailableReason(rt: TronRuntime): string | null {
  switch (staticDisabledReason(rt)) {
    case 'env':
      return 'TRON_SPONSOR_ENABLED is off';
    case 'not_deployed':
      return 'the TRON vault contracts are not deployed on this network yet';
    case 'no_relayer_keys':
      return 'no relayer keys are configured';
    case 'db_indexes':
      return 'the sponsor database indexes are missing';
    default:
      return null;
  }
}

function requireAvailable(rt: TronRuntime): void {
  const reason = unavailableReason(rt);
  if (reason !== null) {
    refuse(
      `TRON sponsorship is not available on ${rt.chain}: ${reason}`,
      'defer',
    );
  }
}

// ---------------------------------------------------------------------------
// Pause switch (TRON_FIX_SPEC §3)
// ---------------------------------------------------------------------------

/** The dashboard's pause switch is re-read at most this often. */
export const CONTROL_CACHE_MS = 15_000;

/**
 * The pause state of this chain, read from tron_sponsor_control at most every
 * 15 s. A read error never pauses by itself: it is logged and the last state
 * that WAS read stays in force (not paused if none was). The env kill switch
 * is the hard stop.
 */
export async function pauseState(
  rt: TronRuntime,
): Promise<{ paused: boolean; reason: string }> {
  const off = { paused: false, reason: '' };
  if (!rt.readControl) return off;
  const now = rt.nowMs();
  const cached = rt.controlCache ?? null;
  if (cached && now - cached.at >= 0 && now - cached.at < CONTROL_CACHE_MS) {
    return { paused: cached.paused, reason: cached.reason };
  }
  try {
    const doc = await rt.readControl();
    const next = doc ?? off;
    rt.controlCache = { at: now, paused: next.paused, reason: next.reason };
    return { paused: next.paused, reason: next.reason };
  } catch (e) {
    log.error(
      `[tronSponsor] ${rt.chain}: pause switch unreadable (${(e as Error).message}); keeping the last known state`,
    );
    return cached ? { paused: cached.paused, reason: cached.reason } : off;
  }
}

async function requireNotPaused(rt: TronRuntime): Promise<void> {
  const { paused, reason } = await pauseState(rt);
  if (paused) {
    refuse(
      `TRON sponsorship is paused on ${rt.chain}${reason ? `: ${reason}` : ''}`,
      'defer',
    );
  }
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

function contextOf(rt: TronRuntime, paused: boolean): TronSponsorContext {
  const n = rt.network;
  const disabledReason: TronSponsorDisabledReason | null =
    staticDisabledReason(rt) ?? (paused ? 'paused' : null);
  return {
    enabled: disabledReason === null,
    paused,
    disabledReason,
    chain: rt.chain,
    chainId: n.chainId.toString(),
    factory: n.factory,
    implementation: n.implementation,
    sponsor: n.sponsor,
    feeCollector: n.feeCollector,
    ceilings: {
      trx: CEILING_TRX_SUN.toString(),
      usdt: CEILING_USDT_UNITS.toString(),
    },
  };
}

/**
 * Synchronous context (the enterprise hook contract): the pause state is the
 * last one read, refreshed in the background, so it is at most one call
 * behind the 15 s cache.
 */
export function getSponsorContext(chain: TronChain): TronSponsorContext {
  const rt = getRuntime(chain);
  pauseState(rt).catch(() => undefined);
  return contextOf(rt, rt.controlCache?.paused === true);
}

/** The context with the pause switch read now (≤ 15 s cache): the HTTP route. */
export async function getSponsorContextFresh(
  chain: TronChain,
  rt: TronRuntime = getRuntime(chain),
): Promise<TronSponsorContext> {
  return contextOf(rt, (await pauseState(rt)).paused);
}

// ---------------------------------------------------------------------------
// Input parsing (every field is untrusted)
// ---------------------------------------------------------------------------

function parseUint(v: unknown, what: string): bigint {
  if (typeof v !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(v)) {
    refuse(`${what} must be a canonical decimal string`);
  }
  return BigInt(v);
}

export function parseVaultConfig(
  signers: unknown,
  threshold: unknown,
): VaultConfig {
  if (
    !Array.isArray(signers) ||
    signers.length === 0 ||
    signers.length > MAX_SIGNERS
  ) {
    refuse(`signers must be an array of 1..${MAX_SIGNERS} TRON addresses`);
  }
  for (const s of signers) {
    if (!isValidAddress(s)) refuse('signers contains an invalid TRON address');
  }
  if (
    typeof threshold !== 'number' ||
    !Number.isInteger(threshold) ||
    threshold < 1 ||
    threshold > signers.length
  ) {
    refuse('threshold must be an integer in 1..signers.length');
  }
  try {
    return buildConfig(signers as string[], threshold);
  } catch (e) {
    refuse(`invalid vault config: ${(e as Error).message}`);
  }
}

/** Strict canonical parse of calls, reusing the SDK's Op JSON parser. */
function parseCalls(calls: unknown): readonly Call[] {
  if (!Array.isArray(calls) || calls.length > MAX_CALLS) {
    refuse(`calls must be an array of at most ${MAX_CALLS} calls`);
  }
  // Same bound as a broadcast Op: the body parser allows 15 MB.
  if (JSON.stringify(calls).length > MAX_OP_JSON_BYTES) {
    refuse('calls are too large');
  }
  try {
    return opFromJson({
      calls,
      nonce: '0',
      deadline: '1',
      fee: { token: TRX_FEE_TOKEN, amount: '0', recipient: ZERO_ADDRESS },
    }).calls;
  } catch (e) {
    refuse(`invalid calls: ${(e as Error).message}`);
  }
}

function parseOp(op: unknown): Op {
  if (!op || typeof op !== 'object' || Array.isArray(op)) {
    refuse('op must be an Op JSON object');
  }
  if (JSON.stringify(op).length > MAX_OP_JSON_BYTES) refuse('op is too large');
  try {
    return opFromJson(op);
  } catch (e) {
    refuse(`invalid op: ${(e as Error).message}`);
  }
}

function parseSignatures(sigs: unknown, cfg: VaultConfig): Uint8Array[] {
  if (
    !Array.isArray(sigs) ||
    sigs.length < cfg.threshold ||
    sigs.length > cfg.signers.length
  ) {
    refuse('signatures must be an array of threshold..signers.length items');
  }
  return sigs.map((s) => {
    if (typeof s !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(s)) {
      refuse('each signature must be 65-byte 0x hex');
    }
    return hexToBytes(s.slice(2).toLowerCase());
  });
}

type FeeKind = 'TRX' | 'USDT';

function feeKindOf(token: string, n: NetworkConfig): FeeKind | null {
  if (isTrxToken(token)) return 'TRX';
  if (n.usdt !== null && token === n.usdt) return 'USDT';
  return null;
}

function feeTokenAddress(kind: FeeKind, n: NetworkConfig): string {
  return kind === 'TRX' ? TRX_FEE_TOKEN : n.usdt!;
}

// ---------------------------------------------------------------------------
// Chain reads
// ---------------------------------------------------------------------------

// Every node read of the relay is charged to ONE shared bucket at the proxy
// Worker (TRON_RL_RELAY, 900/min) and to the provider's daily quota, and a
// request repeats many of them (the SDK's getCodeState alone is
// getcontractinfo + getnowblock + getaccount, per call target). A request
// therefore talks to the node through a scoped client that
//   - answers repeated idempotent reads from a memo (always within one
//     request; across requests for a short time on the quote route only);
//   - on the PUBLIC quote route, charges every real node request to a
//     per-minute budget, so quotes can never use the node capacity that
//     broadcast simulations and receipt polling need.

const CACHED_READ_PATHS = new Set([
  '/wallet/getnowblock',
  '/wallet/getaccount',
  '/wallet/getcontractinfo',
]);
/** Head block reuse across requests (half a block). */
const HEAD_TTL_MS = 1_500;
/** Quote route only: balances and "no code" answers (one block). */
const QUOTE_READ_TTL_MS = 3_000;
/** Quote route only: an address that HAS code keeps it. */
const QUOTE_CODE_TTL_MS = 60_000;
const MAX_SHARED_READS = 5_000;

interface SharedReads {
  entries: Map<string, { at: number; ttl: number; value: Promise<unknown> }>;
  quoteWindowStart: number;
  quoteReadsUsed: number;
}

const sharedReads = new WeakMap<TronHttpClient, SharedReads>();

function sharedReadsOf(client: TronHttpClient): SharedReads {
  let shared = sharedReads.get(client);
  if (!shared) {
    shared = { entries: new Map(), quoteWindowStart: 0, quoteReadsUsed: 0 };
    sharedReads.set(client, shared);
  }
  return shared;
}

function hasRuntimeCode(value: unknown): boolean {
  const code = (value as { runtimecode?: unknown } | null)?.runtimecode;
  return typeof code === 'string' && code.length > 0;
}

type RawPost = (path: string, body: unknown) => Promise<unknown>;

/**
 * A runtime whose client dedupes idempotent reads for ONE request. `quote`
 * additionally shares those answers across quote requests for a few seconds
 * and charges real node requests to the quote budget. The security decisions
 * of a broadcast never use an answer from another request, except the head
 * block (≤ 1.5 s old: it only makes getCodeState's freshness check stricter).
 */
export function scopedRuntime(
  rt: TronRuntime,
  mode: 'quote' | 'broadcast',
): TronRuntime {
  const base = rt.client;
  const raw = (base as unknown as { post: RawPost }).post.bind(base);
  const shared = sharedReadsOf(base);
  const local = new Map<string, Promise<unknown>>();
  const budget = mode === 'quote' ? (rt.quoteNodeReadsPerMinute ?? 0) : 0;

  const spend = (): void => {
    if (budget <= 0) return;
    const now = rt.nowMs();
    if (
      now - shared.quoteWindowStart >= 60_000 ||
      now < shared.quoteWindowStart
    ) {
      shared.quoteWindowStart = now;
      shared.quoteReadsUsed = 0;
    }
    if (shared.quoteReadsUsed >= budget) {
      refuse(
        'TRON quotes are temporarily busy; try again in a minute',
        'defer',
      );
    }
    shared.quoteReadsUsed += 1;
  };

  const post: RawPost = (path, body) => {
    if (!CACHED_READ_PATHS.has(path)) {
      spend();
      return raw(path, body);
    }
    const key = `${path}|${JSON.stringify(body)}`;
    const mine = local.get(key);
    if (mine) return mine;
    const isHead = path === '/wallet/getnowblock';
    const now = rt.nowMs();
    if (isHead || mode === 'quote') {
      const hit = shared.entries.get(key);
      if (hit && now - hit.at >= 0 && now - hit.at < hit.ttl) {
        local.set(key, hit.value);
        return hit.value;
      }
    }
    spend();
    const value = raw(path, body);
    local.set(key, value);
    if (isHead || mode === 'quote') {
      if (shared.entries.size >= MAX_SHARED_READS) shared.entries.clear();
      const entry = {
        at: now,
        ttl: isHead ? HEAD_TTL_MS : QUOTE_READ_TTL_MS,
        value,
      };
      shared.entries.set(key, entry);
      value.then(
        (v) => {
          if (path === '/wallet/getcontractinfo' && hasRuntimeCode(v)) {
            entry.ttl = QUOTE_CODE_TTL_MS;
          }
        },
        () => {
          // Never remember a failed read.
          if (shared.entries.get(key) === entry) shared.entries.delete(key);
          local.delete(key);
        },
      );
    } else {
      value.catch(() => local.delete(key));
    }
    return value;
  };

  const client = Object.create(base) as TronHttpClient;
  Object.defineProperty(client, 'post', { value: post });
  // The scoped runtime shares the real one's mutable state (round-robin
  // index, sponsor metadata, pause cache) through accessors.
  const scoped = Object.create(rt) as TronRuntime;
  Object.defineProperty(scoped, 'client', { value: client });
  for (const key of ['rrIndex', 'sponsorMeta', 'controlCache'] as const) {
    Object.defineProperty(scoped, key, {
      get: () => rt[key],
      set: (v: never) => {
        rt[key] = v;
      },
    });
  }
  return scoped;
}

async function sponsorMeta(rt: TronRuntime): Promise<SponsorMeta> {
  const now = rt.nowMs();
  if (rt.sponsorMeta && now - rt.sponsorMeta.at < SPONSOR_META_TTL_MS) {
    return rt.sponsorMeta.meta;
  }
  const c = await rt.client.getContract(rt.network.sponsor!);
  if (c === null || c.originAddress === null) {
    refuse('TRON sponsor contract not found on chain', 'defer');
  }
  const meta: SponsorMeta = {
    origin: c.originAddress,
    originEnergyLimit: c.originEnergyLimit,
    consumeUserResourcePercent: c.consumeUserResourcePercent,
  };
  rt.sponsorMeta = { at: now, meta };
  return meta;
}

async function trc20BalanceOrZero(
  rt: TronRuntime,
  token: string,
  holder: string,
): Promise<bigint> {
  try {
    return await rt.client.trc20BalanceOf(token, holder);
  } catch (e) {
    if (e instanceof TronSponsorRefusal) throw e; // e.g. the quote read budget
    return 0n;
  }
}

/** Energy of one call made BY the vault. */
async function callEnergy(
  rt: TronRuntime,
  vault: string,
  deployed: boolean,
  call: Call,
  index: number,
): Promise<bigint> {
  if (call.data.length === 0) {
    // Plain TRX (or TRC-10) transfer: no token frame to simulate.
    // Only a transfer that moves value activates a new account: an empty
    // zero-value call never does, so it is not given that allowance (slack
    // in the estimate is slack in the ×1.25 simulation check).
    let e = ENERGY.TRX_CALL;
    if (
      (call.value > 0n || call.tokenValue > 0n) &&
      call.to !== vault &&
      (await rt.client.getAccount(call.to)) === null
    ) {
      e += ENERGY.NEW_ACCOUNT;
    }
    return e;
  }
  if (call.to === vault && !deployed) return ENERGY.SELF_CALL;
  const sim = await rt.client.triggerConstant({
    owner: vault,
    contract: call.to,
    data: call.data,
    callValue: call.value,
    ...(call.tokenId > 0n
      ? { tokenId: call.tokenId, callTokenValue: call.tokenValue }
      : {}),
  });
  if (!sim.ok) {
    refuse(`call #${index} would fail: ${simulationFailure(sim).message}`);
  }
  return sim.energyUsed;
}

/** Energy of a TRC-20 (USDT) fee: transfer + 2 × balanceOf + bookkeeping. */
async function usdtFeeEnergy(
  rt: TronRuntime,
  vault: string,
  usdtBalance: bigint,
): Promise<bigint> {
  const usdt = rt.network.usdt!;
  if (usdtBalance <= 0n) return ENERGY.USDT_FEE_FALLBACK;
  const amount = usdtBalance < 1_000_000n ? usdtBalance : 1_000_000n;
  const [t, b] = await Promise.all([
    rt.client.triggerConstant({
      owner: vault,
      contract: usdt,
      data: encodeTrc20Transfer(rt.network.feeCollector!, amount),
    }),
    rt.client.triggerConstant({
      owner: vault,
      contract: usdt,
      data: encodeTrc20BalanceOf(vault),
    }),
  ]);
  if (!t.ok || !b.ok) return ENERGY.USDT_FEE_FALLBACK;
  return t.energyUsed + 2n * b.energyUsed + ENERGY.TRC20_FEE_OVERHEAD;
}

interface EnergyEstimate {
  trx: bigint;
  usdt: bigint;
}

async function estimateOpEnergy(
  rt: TronRuntime,
  p: {
    vault: string;
    deployed: boolean;
    threshold: number;
    calls: readonly Call[];
    coldNonceWord: boolean;
    usdtBalance: bigint;
  },
): Promise<EnergyEstimate> {
  let calls = 0n;
  for (let i = 0; i < p.calls.length; i++) {
    calls += await callEnergy(rt, p.vault, p.deployed, p.calls[i], i);
  }
  const base =
    baseEnergy({
      threshold: p.threshold,
      deployed: p.deployed,
      coldNonceWord: p.coldNonceWord,
      callCount: p.calls.length,
    }) + calls;
  return {
    trx: base + ENERGY.TRX_FEE,
    usdt: base + (await usdtFeeEnergy(rt, p.vault, p.usdtBalance)),
  };
}

async function isColdNonceWord(
  rt: TronRuntime,
  vault: string,
  deployed: boolean,
  nonce: bigint,
): Promise<boolean> {
  if (!deployed) return true;
  const { word } = nonceBitPosition(nonce);
  return (await rt.client.nonceBitmap(vault, word)) === 0n;
}

// ---------------------------------------------------------------------------
// Nonce reservations (consumer)
// ---------------------------------------------------------------------------

async function lowestFreeNonce(
  rt: TronRuntime,
  vault: string,
  deployed: boolean,
  reserved: Set<string>,
): Promise<{ nonce: bigint; cold: boolean }> {
  for (let word = 0n; word < MAX_NONCE_WORDS_SCANNED; word++) {
    const bitmap = deployed ? await rt.client.nonceBitmap(vault, word) : 0n;
    for (let bit = 0n; bit < 256n; bit++) {
      const n = (word << 8n) | bit;
      if (isNonceSetInWord(bitmap, n) || reserved.has(n.toString())) continue;
      return { nonce: n, cold: bitmap === 0n };
    }
  }
  refuse('no free nonce in the first 16,384 nonces of this vault');
}

/**
 * Pick the lowest nonce that is neither used on-chain nor reserved by an
 * unexpired quote, and reserve it until `deadline` (unique index on
 * chain+vault+nonce makes concurrent quotes pick different nonces).
 */
export async function pickAndReserveNonce(
  rt: TronRuntime,
  vault: string,
  deployed: boolean,
  deadline: bigint,
): Promise<{ nonce: bigint; coldNonceWord: boolean }> {
  const { reservations } = await rt.collections();
  const now = new Date(rt.nowMs());
  await reservations.deleteMany({
    chain: rt.chain,
    vault,
    expiresAt: { $lte: now },
  });
  const active = await reservations
    .find({ chain: rt.chain, vault, expiresAt: { $gt: now } })
    .toArray();
  const relayOwned = active
    .filter((r) => r.source === 'relay')
    .sort(
      (a, b) =>
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
  const evict = relayOwned.slice(
    0,
    Math.max(0, relayOwned.length - MAX_ACTIVE_RESERVATIONS_PER_VAULT + 1),
  );
  for (const r of evict) {
    await reservations.deleteOne({ chain: rt.chain, vault, nonce: r.nonce });
  }
  const evicted = new Set(evict.map((r) => String(r.nonce)));
  const reserved = new Set(
    active.map((r) => String(r.nonce)).filter((n) => !evicted.has(n)),
  );
  for (let attempt = 0; attempt < 8; attempt++) {
    const { nonce, cold } = await lowestFreeNonce(
      rt,
      vault,
      deployed,
      reserved,
    );
    try {
      await reservations.insertOne({
        chain: rt.chain,
        vault,
        nonce: nonce.toString(),
        source: 'relay',
        deadline: deadline.toString(),
        expiresAt: new Date(Number(deadline) * 1000),
        createdAt: now,
        energy: null,
      });
      return { nonce, coldNonceWord: cold };
    } catch (e) {
      if (!isDuplicateKeyError(e)) throw e;
      reserved.add(nonce.toString());
    }
  }
  refuse('could not reserve a nonce for this vault; retry', 'defer');
}

/**
 * The energy-relevant shape of a call list: targets, selectors, recipients
 * and which amounts are non-zero — but not the amounts themselves, so a
 * send-max Op rebuilt with `maxSendable` still matches its quote.
 */
export function callsShapeKey(calls: readonly Call[]): string {
  const parts = calls.map((c) => {
    let transfer: ReturnType<typeof decodeTrc20Transfer>;
    try {
      transfer = c.data.length > 0 ? decodeTrc20Transfer(c.data) : null;
    } catch {
      transfer = null;
    }
    const data = transfer
      ? `trc20:${transfer.to}:${transfer.amount > 0n ? 1 : 0}`
      : bytesToHex(c.data);
    return [
      c.to,
      c.value > 0n ? 1 : 0,
      c.tokenId.toString(),
      c.tokenValue > 0n ? 1 : 0,
      data,
    ].join('|');
  });
  return createHash('sha256').update(parts.join(';')).digest('hex');
}

/**
 * The energy quoted for (vault, nonce), but only if that quote was for the
 * same calls. Anyone can quote any vault (its signers are public once it has
 * executed), and a public quote may take over a nonce whose reservation was
 * evicted: without this binding, an attacker's tiny quote on a victim's
 * nonce would make the victim's broadcast fail the ×1.25 check.
 */
const QUOTED_FEE_VAULT = '#quote';

function quotedFeeKey(vault: string, nonce: bigint, callsKey: string): string {
  return createHash('sha256')
    .update(`${vault}|${nonce.toString()}|${callsKey}`)
    .digest('hex');
}

/**
 * Remember the price the relay quoted for (vault, nonce, these calls) until
 * the quote's deadline: a public broadcast of that Op must pay it
 * (acceptLocked). It lives under its own key — not on the nonce reservation,
 * which anyone's later quote for the vault can evict and take over — so a
 * stranger quoting a victim's vault can never raise the price the victim's
 * already signed Op is held to. A repeat of the same quote keeps the LOWEST
 * price quoted: every one of them was the relay's own price.
 */
async function rememberQuotedFee(
  rt: TronRuntime,
  vault: string,
  nonce: bigint,
  callsKey: string,
  fee: { trx: bigint; usdt: bigint | null },
  deadline: bigint,
  nowMs: number,
): Promise<void> {
  const { reservations } = await rt.collections();
  const key = {
    chain: rt.chain,
    vault: QUOTED_FEE_VAULT,
    nonce: quotedFeeKey(vault, nonce, callsKey),
  };
  const prev = await reservations.findOne(key);
  const lower = (now: bigint | null, before: unknown): string | null => {
    const b =
      typeof before === 'string' && /^[1-9][0-9]{0,30}$/.test(before)
        ? BigInt(before)
        : null;
    if (now === null) return b === null ? null : b.toString();
    return (b !== null && b < now ? b : now).toString();
  };
  const prevExpires = prev ? new Date(prev.expiresAt).getTime() : 0;
  const expires = Math.max(Number(deadline) * 1000, prevExpires || 0);
  await reservations.updateOne(
    key,
    {
      $set: {
        ...key,
        source: 'quote',
        fee: {
          trx: lower(fee.trx, prev?.fee?.trx),
          usdt: lower(fee.usdt, prev?.fee?.usdt),
        },
        expiresAt: new Date(expires),
      },
      $setOnInsert: { createdAt: new Date(nowMs) },
    },
    { upsert: true },
  );
}

async function quoteOnRecord(
  rt: TronRuntime,
  vault: string,
  nonce: bigint,
  kind: FeeKind,
  callsKey: string,
): Promise<{ energy: bigint | null; fee: bigint | null }> {
  const { reservations } = await rt.collections();
  const r = await reservations.findOne({
    chain: rt.chain,
    vault,
    nonce: nonce.toString(),
  });
  const field = kind === 'TRX' ? 'trx' : 'usdt';
  // The quoted PRICE is kept apart from the nonce reservation (which another
  // quote can evict and take over): see rememberQuotedFee.
  const q = await reservations.findOne({
    chain: rt.chain,
    vault: QUOTED_FEE_VAULT,
    nonce: quotedFeeKey(vault, nonce, callsKey),
  });
  const f = q?.fee?.[field];
  const e = r && r.callsKey === callsKey ? r.energy?.[field] : undefined;
  return {
    energy:
      typeof e === 'number' && Number.isSafeInteger(e) && e > 0
        ? BigInt(e)
        : null,
    // The fee the relay quoted for this fee token (markup + floor included).
    fee:
      typeof f === 'string' && /^[1-9][0-9]{0,30}$/.test(f) ? BigInt(f) : null,
  };
}

// ---------------------------------------------------------------------------
// Quote
// ---------------------------------------------------------------------------

export interface QuoteOptions {
  /**
   * True only for the enterprise hook: allows a caller-chosen nonce, a
   * deadline up to 31 days and a custom markup. The public HTTP route is
   * never trusted (a public nonce parameter would let anyone overwrite the
   * quoted energy another member's broadcast is checked against).
   */
  trusted: boolean;
}

function parseDeadline(v: unknown, nowS: bigint, maxWindowS: bigint): bigint {
  if (v === undefined) return nowS + CONSUMER_DEFAULT_DEADLINE_S;
  const d = parseUint(v, 'deadline');
  if (d <= nowS + MIN_DEADLINE_MARGIN_S)
    refuse('deadline is too close or in the past');
  if (d > nowS + maxWindowS) refuse('deadline is too far in the future');
  return d;
}

function tokenOutflows(
  calls: readonly Call[],
  usdt: string,
  skipIndex: number,
): { trx: bigint; usdt: bigint } {
  let trx = 0n;
  let usdtOut = 0n;
  calls.forEach((c, i) => {
    if (i === skipIndex) return;
    trx += c.value;
    if (c.to === usdt) {
      const t = decodeTrc20Transfer(c.data);
      if (t) usdtOut += t.amount;
    }
  });
  return { trx, usdt: usdtOut };
}

function findMaxCall(calls: readonly Call[], token: string): number {
  const matches: number[] = [];
  calls.forEach((c, i) => {
    const hit =
      token === TRX_FEE_TOKEN
        ? c.data.length === 0 && c.tokenValue === 0n && c.value > 0n
        : c.to === token && decodeTrc20Transfer(c.data) !== null;
    if (hit) matches.push(i);
  });
  if (matches.length !== 1) {
    refuse('max requires exactly one transfer of that token in calls');
  }
  return matches[0];
}

// ---------------------------------------------------------------------------
// Sponsorable calls
// ---------------------------------------------------------------------------
//
// S pays for reverts, and a transaction is simulated a few seconds before it
// executes. A call target whose behaviour can differ between the simulation
// and the real execution (block number, timestamp, energy left, …) could pass
// simulation and then revert on-chain after burning up to the sponsor's
// origin_energy_limit — with no fee paid, from a vault the attacker controls
// and at zero cost to them. So only calls whose executed code is known and
// deterministic are sponsored:
//   - TRX / TRC-10 to an account WITHOUT code (the node must say so: an empty
//     getcontractinfo for an account typed Contract is "unknown", never "no
//     code"), or to an SSP vault clone of our own implementation (its
//     receive() is empty);
//   - `transfer(address,uint256)` on a TRC-20 in the relay's token whitelist;
//   - the vault's own nonce invalidation (`invalidateNonces`: it only burns
//     nonces).
// NOT the Stake 2.0 self-calls (freeze / unfreeze, delegate resources to
// another account, vote, …): they need an explicit org policy opt-in
// (TRON_SSP_CONTRACT §5.3), which this public relay cannot see — and the
// enterprise backend never builds them (it cancels with zero-call Ops).
// Everything else can still execute — self-paid, through the escape hatch.

const CLONE_RUNTIME_PREFIX = '363d3d373d3d3d363d73';
const CLONE_RUNTIME_SUFFIX = '5af43d82803e903d91602b57fd5bf3';

function sponsorableTokens(chain: TronChain): ReadonlySet<string> {
  return new Set(
    tokenLists[chain]()
      .map((t) => t.contract)
      .filter((c) => c !== ''),
  );
}

/**
 * True when `to` has no code, or is an SSP vault clone of our implementation.
 * "No code" needs the node's word for it on both reads (TRX-5): a lagging,
 * pruned or failed-over node may answer `{}` to getcontractinfo for a real
 * contract, so an account typed `Contract` with no code in the answer is
 * 'unknown' and refused, never sponsored as a plain account.
 */
async function isSafeValueRecipient(
  rt: TronRuntime,
  to: string,
): Promise<boolean> {
  const state = await rt.client.getCodeState(to);
  if (state === 'none') return true;
  if (state === 'unknown') return false;
  const info = await rt.client.getContractInfo(to);
  // The node changed its answer between two reads: fail closed.
  if (info === null || info.runtimeCode.length === 0) return false;
  const impl = rt.network.implementation;
  if (impl === null) return false;
  const code = bytesToHex(info.runtimeCode).toLowerCase();
  const expectedPrefix =
    CLONE_RUNTIME_PREFIX +
    toHex20(impl).replace(/^0x/, '').toLowerCase() +
    CLONE_RUNTIME_SUFFIX;
  // EIP-1167 runtime (45 bytes) followed by the 32-byte configHash argument.
  return code.length === (45 + 32) * 2 && code.startsWith(expectedPrefix);
}

export async function assertSponsorableCalls(
  rt: TronRuntime,
  vault: string,
  calls: readonly Call[],
): Promise<void> {
  const tokens = sponsorableTokens(rt.chain);
  const selfPay = 'pay the network fee yourself to run it';
  for (const [i, c] of calls.entries()) {
    if ((c.value > 0n || c.tokenValue > 0n) && c.to === vault) {
      refuse(`call ${i}: a TRX / TRC-10 transfer to the vault itself`);
    }
    if (c.tokenValue > 0n) {
      if (!(await isSafeValueRecipient(rt, c.to))) {
        refuse(
          `call ${i}: a TRC-10 transfer to a contract can't be sponsored; ${selfPay}`,
        );
      }
      continue;
    }
    if (c.data.length === 0) {
      // EVERY empty-calldata call, whatever its value: a call with no value
      // and no calldata still runs the target's fallback(), i.e. unknown code
      // that can tell the simulation (energy cap 1.2M) from the broadcast
      // (cap 1.25 × simulated) and burn S's energy for free. Only the vault
      // itself (its own empty receive(); value is refused above) is exempt.
      if (c.to !== vault && !(await isSafeValueRecipient(rt, c.to))) {
        refuse(
          c.value > 0n
            ? `call ${i}: a TRX transfer to a contract can't be sponsored; ${selfPay}`
            : `call ${i}: an empty call to a contract can't be sponsored; ${selfPay}`,
        );
      }
      continue;
    }
    if (c.to === vault) {
      const action = c.value === 0n ? decodeSelfCall(c.data) : null;
      if (action === null) refuse(`call ${i}: unsupported vault self-call`);
      if (isStakingSelfCall(action.action)) {
        // TRX-3: Stake 2.0 needs an org policy opt-in this relay cannot see.
        refuse(
          `call ${i}: staking self-calls (${action.action}) can't be sponsored; ${selfPay}`,
        );
      }
      continue;
    }
    if (c.value === 0n && tokens.has(c.to)) {
      // decodeTrc20Transfer returns null (not throws) for anything that is not
      // exactly a canonical transfer(address,uint256) — e.g. approve().
      let transfer: ReturnType<typeof decodeTrc20Transfer>;
      try {
        transfer = decodeTrc20Transfer(c.data);
      } catch {
        transfer = null;
      }
      if (transfer !== null) continue;
    }
    refuse(
      `call ${i}: only TRX, TRC-10 and whitelisted TRC-20 transfers can be sponsored; ${selfPay}`,
    );
  }
}

export async function quoteWithRuntime(
  baseRt: TronRuntime,
  req: TronQuoteRequest,
  opts: QuoteOptions,
): Promise<TronQuote> {
  if (!req || typeof req !== 'object') refuse('invalid quote request');
  requireAvailable(baseRt);
  await requireNotPaused(baseRt);
  // Only the public route is charged to the quote read budget: the enterprise
  // hook is authenticated and rate limited by the enterprise module.
  const rt = scopedRuntime(baseRt, opts.trusted ? 'broadcast' : 'quote');
  const n = rt.network;
  const cfg = parseVaultConfig(req.signers, req.threshold);
  const vault = deriveVault(n, cfg).address;
  const calls = parseCalls(req.calls);
  await assertSponsorableCalls(rt, vault, calls);
  if (!opts.trusted && (req.nonce !== undefined || req.markup !== undefined)) {
    refuse('nonce and markup are chosen by the relay');
  }
  const markup =
    req.markup === undefined ? rt.defaultMarkup : validateMarkup(req.markup);
  const nowMs = rt.nowMs();
  const nowS = BigInt(Math.floor(nowMs / 1000));
  const deadline = parseDeadline(
    req.deadline,
    nowS,
    opts.trusted ? MAX_DEADLINE_WINDOW_S : CONSUMER_MAX_DEADLINE_S,
  );
  let requested: FeeKind | null = null;
  if (req.feeToken !== undefined) {
    requested =
      typeof req.feeToken === 'string' ? feeKindOf(req.feeToken, n) : null;
    if (requested === null) refuse('feeToken must be TRX or the network USDT');
  }
  let maxToken: string | null = null;
  let maxIndex = -1;
  if (req.max !== undefined) {
    const t = req.max?.token;
    if (typeof t !== 'string') refuse('max.token must be a string');
    maxToken = isTrxToken(t) ? TRX_FEE_TOKEN : t;
    if (!isValidAddress(maxToken))
      refuse('max.token must be TRX or a TRC-20 address');
    maxIndex = findMaxCall(calls, maxToken);
  }

  const usdt = n.usdt!;
  const [deployed, account, usdtBalance] = await Promise.all([
    rt.client.hasCode(vault),
    rt.client.getAccount(vault),
    trc20BalanceOrZero(rt, usdt, vault),
  ]);
  const trxBalance = account?.balance ?? 0n;

  let nonce: bigint;
  let coldNonceWord: boolean;
  let reservedHere = false;
  if (req.nonce !== undefined) {
    nonce = parseUint(req.nonce, 'nonce');
    if (deployed) {
      const { word } = nonceBitPosition(nonce);
      const bitmap = await rt.client.nonceBitmap(vault, word);
      if (isNonceSetInWord(bitmap, nonce)) refuse('nonce is already used');
      coldNonceWord = bitmap === 0n;
    } else {
      coldNonceWord = true;
    }
  } else {
    ({ nonce, coldNonceWord } = await pickAndReserveNonce(
      rt,
      vault,
      deployed,
      deadline,
    ));
    reservedHere = true;
  }

  const { reservations } = await rt.collections();
  try {
    const energy = await estimateOpEnergy(rt, {
      vault,
      deployed,
      threshold: cfg.threshold,
      calls,
      coldNonceWord,
      usdtBalance,
    });
    const bandwidthBytes = executeBandwidthBytes({
      owner: rt.relayers[0].address,
      sponsor: n.sponsor!,
      config: cfg,
      op: buildOp({ calls, nonce, deadline, fee: trxFee(1n, n.feeCollector!) }),
      nowMs: BigInt(nowMs),
    });
    const rates = rt.rates();
    const common = {
      bandwidthBytes,
      energyPriceSun: rt.energyPriceSun,
      markup,
      rates,
    };
    const feeTrx = priceFee({ token: 'TRX', energy: energy.trx, ...common });
    let feeUsdt: bigint | null = null;
    try {
      feeUsdt = priceFee({ token: 'USDT', energy: energy.usdt, ...common });
    } catch {
      feeUsdt = null; // no trustworthy TRX/USD rate: TRX only
    }
    if (requested === 'USDT' && feeUsdt === null) {
      refuse('USDT fees are unavailable right now (no TRX/USD rate)', 'defer');
    }

    const out = tokenOutflows(calls, usdt, maxIndex);
    const maxIsTrx = maxToken === TRX_FEE_TOKEN;
    const trxCovers = trxBalance >= out.trx + feeTrx;
    const trxCoversWithBuffer =
      trxBalance >= out.trx + feeTrx + (maxIsTrx ? 0n : TRX_FEE_BUFFER_SUN);
    const usdtCovers = feeUsdt !== null && usdtBalance >= out.usdt + feeUsdt;

    let kind: FeeKind;
    let sponsorAvailable = true;
    let reason: string | undefined;
    if (requested !== null) {
      kind = requested;
      sponsorAvailable = kind === 'TRX' ? trxCovers : usdtCovers;
    } else if (trxCoversWithBuffer) {
      kind = 'TRX';
    } else if (usdtCovers) {
      kind = 'USDT';
    } else {
      kind = 'TRX';
      sponsorAvailable = false;
    }
    if (!sponsorAvailable) {
      reason =
        feeUsdt === null
          ? `INSUFFICIENT_FEE_BALANCE: the vault needs ${feeTrx} sun of TRX for the network fee`
          : `INSUFFICIENT_FEE_BALANCE: the vault needs ${feeTrx} sun of TRX or ${feeUsdt} USDT units for the network fee`;
    } else {
      // The broadcast refuses an unproven vault above its lower cap (TRX-1):
      // say so now instead of letting the members sign a doomed Op.
      const estimate = kind === 'TRX' ? energy.trx : energy.usdt;
      const newVaultCap = newVaultEnergyCap(
        rt.newVaultMaxSponsoredEnergy,
        cfg.threshold,
      );
      if (estimate > newVaultCap && !(await isProvenVault(rt, vault))) {
        sponsorAvailable = false;
        reason = `NEW_VAULT_ENERGY_CAP: this operation needs about ${estimate} energy, above the ${newVaultCap} sponsored for a vault that has not yet paid ${rt.newVaultPaidOps} sponsored fees; split it or pay the network fee yourself`;
      }
    }
    const feeAmount = kind === 'TRX' ? feeTrx : feeUsdt!;
    const feeToken = feeTokenAddress(kind, n);

    let maxSendable: TronQuote['maxSendable'];
    if (maxToken !== null) {
      const balance = maxIsTrx
        ? trxBalance
        : maxToken === usdt
          ? usdtBalance
          : await trc20BalanceOrZero(rt, maxToken, vault);
      const others = maxIsTrx ? out.trx : maxToken === usdt ? out.usdt : 0n;
      let left = balance - others - (feeToken === maxToken ? feeAmount : 0n);
      if (left < 0n) left = 0n;
      maxSendable = { token: maxToken, amount: left.toString() };
    }

    const energyRecord = {
      trx: Number(energy.trx),
      usdt: Number(energy.usdt),
    };
    const key = { chain: rt.chain, vault, nonce: nonce.toString() };
    const callsKey = callsShapeKey(calls);
    if (reservedHere) {
      await reservations.updateOne(key, {
        $set: { energy: energyRecord, callsKey },
      });
    } else {
      await reservations.updateOne(
        key,
        {
          $set: {
            ...key,
            source: 'supplied',
            deadline: deadline.toString(),
            expiresAt: new Date(Number(deadline) * 1000),
            energy: energyRecord,
            callsKey,
          },
          $setOnInsert: { createdAt: new Date(nowMs) },
        },
        { upsert: true },
      );
    }

    // The quoted price per fee token: what a public broadcast of this Op
    // must pay (acceptLocked).
    await rememberQuotedFee(
      rt,
      vault,
      nonce,
      callsKey,
      { trx: feeTrx, usdt: feeUsdt },
      deadline,
      nowMs,
    );

    const quote: TronQuote = {
      vault,
      deployed,
      nonce: nonce.toString(),
      deadline: deadline.toString(),
      fee: {
        token: feeToken,
        amount: feeAmount.toString(),
        recipient: n.feeCollector!,
      },
      feeOptions: [
        { token: TRX_FEE_TOKEN, amount: feeTrx.toString() },
        ...(feeUsdt !== null
          ? [{ token: usdt, amount: feeUsdt.toString() }]
          : []),
      ],
      energy: {
        estimate: (kind === 'TRX' ? energy.trx : energy.usdt).toString(),
      },
      sponsorAvailable,
      ...(reason !== undefined ? { unavailableReason: reason } : {}),
      ...(maxSendable !== undefined ? { maxSendable } : {}),
    };
    return quote;
  } catch (e) {
    if (reservedHere) {
      await reservations
        .deleteOne({ chain: rt.chain, vault, nonce: nonce.toString() })
        .catch(() => undefined);
    }
    throw e;
  }
}

export async function quote(
  req: TronQuoteRequest,
  opts: QuoteOptions = { trusted: false },
): Promise<TronQuote> {
  if (!req || typeof req !== 'object' || !isTronChain(req.chain)) {
    refuse('Invalid or unsupported TRON chain');
  }
  return quoteWithRuntime(getRuntime(req.chain), req, opts);
}

// ---------------------------------------------------------------------------
// Energy provisioning
// ---------------------------------------------------------------------------

/**
 * Energy committed to recent broadcasts that the node's resource figure may
 * not reflect yet (not in a block, or the block not seen by the node that
 * answered). Without it, two Ops of DIFFERENT vaults checked at the same time
 * both see S's full energy; the second then runs OUT_OF_ENERGY and burns what
 * S has left with no fee paid. Commitments are documents in the reservations
 * collection, so every relay process (and a restarted one) sees them.
 */
async function liveCommittedEnergy(
  rt: TronRuntime,
  nowMs: number,
): Promise<bigint> {
  const { reservations } = await rt.collections();
  const live = await reservations
    .find({
      chain: rt.chain,
      vault: COMMITTED_ENERGY_VAULT,
      expiresAt: { $gt: new Date(nowMs) },
    })
    .limit(MAX_FAILURE_EVENTS_READ)
    .toArray();
  let sum = 0n;
  for (const c of live) {
    const e = c.energy;
    if (typeof e !== 'number' || !Number.isSafeInteger(e) || e < 0) {
      throw new Error('malformed sponsor energy commitment');
    }
    sum += BigInt(e);
  }
  return sum;
}

async function insertCommitment(
  rt: TronRuntime,
  need: bigint,
  digestHex: string,
): Promise<string> {
  const { reservations } = await rt.collections();
  const now = rt.nowMs();
  const id = `${digestHex}:${randomBytes(8).toString('hex')}`;
  await reservations.insertOne({
    chain: rt.chain,
    vault: COMMITTED_ENERGY_VAULT,
    nonce: id,
    source: 'committed',
    energy: Number(need),
    createdAt: new Date(now),
    expiresAt: new Date(now + COMMITTED_ENERGY_WINDOW_MS),
  });
  return id;
}

async function removeCommitment(rt: TronRuntime, id: string): Promise<void> {
  const { reservations } = await rt.collections();
  await reservations
    .deleteOne({ chain: rt.chain, vault: COMMITTED_ENERGY_VAULT, nonce: id })
    .catch((e: unknown) =>
      log.warn(
        `[tronSponsor] ${rt.chain}: commitment cleanup failed: ${(e as Error).message}`,
      ),
    );
}

const RENTAL_VAULT = '#rental';
const DEFAULT_RENTALS_PER_HOUR = 30;

/**
 * Claim one of the hour's rental slots (insert-then-count, like the energy
 * commitments). The slot is keyed by the order id, so a retry of the same
 * order within its minute — which the provider answers idempotently, without
 * buying again — does not take a second slot. A claimed slot is kept for the
 * hour even when the rental then fails: the cap bounds attempts.
 */
async function claimRentalSlot(
  rt: TronRuntime,
  clientOrderId: string,
): Promise<boolean> {
  const cap = rt.rentalMaxPerHour ?? DEFAULT_RENTALS_PER_HOUR;
  const { reservations } = await rt.collections();
  const now = rt.nowMs();
  const key = { chain: rt.chain, vault: RENTAL_VAULT, nonce: clientOrderId };
  let inserted = false;
  try {
    await reservations.insertOne({
      ...key,
      source: 'rental',
      createdAt: new Date(now),
      expiresAt: new Date(now + 3_600_000),
    });
    inserted = true;
  } catch (e) {
    if (!isDuplicateKeyError(e)) throw e;
  }
  if (!inserted) return true; // this order already holds its slot
  const live = await reservations.countDocuments({
    chain: rt.chain,
    vault: RENTAL_VAULT,
    expiresAt: { $gt: new Date(now) },
  });
  if (live <= cap) return true;
  await reservations.deleteOne(key).catch(() => undefined);
  return false;
}

/**
 * S must hold `need` energy beyond everything already committed. Insert-then-
 * sum: our commitment goes in FIRST, then all live commitments (ours
 * included) are summed — of two processes racing, at least the later reader
 * sees both, so S can never be committed beyond its energy. Two commitments
 * that only collided with each other back off and retry; a real shortage
 * rents (when configured) or refuses.
 */
async function ensureSponsorEnergy(
  rt: TronRuntime,
  origin: string,
  need: bigint,
  digestHex: string,
): Promise<void> {
  const unavailable =
    'TRON sponsor temporarily unavailable (sponsor energy is low); try again later or pay the network fee yourself';
  const accounting = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      log.error(
        `[tronSponsor] ${rt.chain}: energy commitment bookkeeping failed: ${(e as Error).message}`,
      );
      refuse(
        'TRON sponsor temporarily unavailable (energy accounting unavailable); try again later or pay the network fee yourself',
        'defer',
      );
    }
  };
  for (let attempt = 0; ; attempt++) {
    const res = await rt.client.getAccountResource(origin);
    const id = await accounting(() => insertCommitment(rt, need, digestHex));
    let committed: bigint;
    try {
      committed = await accounting(() => liveCommittedEnergy(rt, rt.nowMs()));
    } catch (e) {
      await removeCommitment(rt, id);
      throw e;
    }
    if (res.availableEnergy >= committed) return;
    const others = committed - need;
    if (
      res.availableEnergy >= need &&
      others > 0n &&
      attempt < COMMIT_RETRIES
    ) {
      // We would fit alone: a concurrent commitment collided with ours.
      // Both may have seen each other, so both back off (randomised).
      await removeCommitment(rt, id);
      await lockPause(25 + Math.floor(Math.random() * 100));
      continue;
    }
    if (rt.rental === null) {
      await removeCommitment(rt, id);
      log.warn(
        `[tronSponsor] ${rt.chain}: S ${origin} has ${res.availableEnergy} energy (${others} committed to pending broadcasts), needs ${need}; no rental provider, refusing`,
      );
      refuse(unavailable, 'defer');
    }
    const shortfall = ((committed - res.availableEnergy) * 11n) / 10n;
    let quantity = ((shortfall + 999n) / 1000n) * 1000n;
    if (quantity < CATFEE_MIN_QUANTITY) quantity = CATFEE_MIN_QUANTITY;
    if (quantity > CATFEE_MAX_QUANTITY) quantity = CATFEE_MAX_QUANTITY;
    // Idempotent per Op and minute: a retried request never buys twice.
    const clientOrderId = `ssp-${digestHex.slice(2, 34)}-${Math.floor(rt.nowMs() / 60_000)}`;
    // The provider's own hourly cap lives in process memory; this one is in
    // Mongo, so a restart or a second relay process cannot reset it.
    let rentalAllowed: boolean;
    try {
      rentalAllowed = await accounting(() =>
        claimRentalSlot(rt, clientOrderId),
      );
    } catch (e) {
      await removeCommitment(rt, id);
      throw e;
    }
    if (!rentalAllowed) {
      await removeCommitment(rt, id);
      log.error(
        `[tronSponsor] ${rt.chain}: energy rental cap reached (${rt.rentalMaxPerHour ?? DEFAULT_RENTALS_PER_HOUR} per hour); refusing to rent more`,
      );
      refuse(unavailable, 'defer');
    }
    try {
      const { orderId } = await rt.rental.rent({
        receiver: origin,
        quantity,
        clientOrderId,
      });
      log.info(
        `[tronSponsor] ${rt.chain}: rented ${quantity} energy for S via ${rt.rental.name} (order ${orderId})`,
      );
    } catch (e) {
      await removeCommitment(rt, id);
      log.warn(
        `[tronSponsor] ${rt.chain}: energy rental failed: ${(e as Error).message}`,
      );
      refuse(unavailable, 'defer');
    }
    const after = await rt.client.getAccountResource(origin);
    let afterCommitted: bigint;
    try {
      afterCommitted = await accounting(() =>
        liveCommittedEnergy(rt, rt.nowMs()),
      );
    } catch (e) {
      await removeCommitment(rt, id);
      throw e;
    }
    if (after.availableEnergy < afterCommitted) {
      await removeCommitment(rt, id);
      refuse(unavailable, 'defer');
    }
    // The rental may have taken a while: hold the commitment a full window
    // from now (until this broadcast is surely in a block).
    const { reservations } = await rt.collections();
    await reservations
      .updateOne(
        { chain: rt.chain, vault: COMMITTED_ENERGY_VAULT, nonce: id },
        {
          $set: {
            expiresAt: new Date(rt.nowMs() + COMMITTED_ENERGY_WINDOW_MS),
          },
        },
      )
      .catch(() => undefined);
    return;
  }
}

// ---------------------------------------------------------------------------
// Broadcast (the acceptance rule)
// ---------------------------------------------------------------------------

async function pickRelayer(rt: TronRuntime, bytes: bigint): Promise<Relayer> {
  const count = rt.relayers.length;
  for (let k = 0; k < count; k++) {
    const idx = (rt.rrIndex + k) % count;
    const r = rt.relayers[idx];
    try {
      const [res, acct] = await Promise.all([
        rt.client.getAccountResource(r.address),
        rt.client.getAccount(r.address),
      ]);
      const burnable = acct?.balance ?? 0n;
      if (res.availableBandwidth >= bytes || burnable >= bytes * 1000n) {
        rt.rrIndex = (idx + 1) % count;
        return r;
      }
      log.warn(
        `[tronSponsor] ${rt.chain}: relayer ${r.address} lacks bandwidth/TRX for ${bytes} bytes`,
      );
    } catch (e) {
      log.warn(
        `[tronSponsor] ${rt.chain}: relayer ${r.address} check failed: ${(e as Error).message}`,
      );
    }
  }
  refuse(
    'TRON sponsor temporarily unavailable (no relayer can pay bandwidth)',
    'defer',
  );
}

export interface SponsoredOpRecord {
  txid: string;
  digest: string;
  chain: TronChain;
  vault: string;
  nonce: string;
  relayer: string;
  energyUsed: number | null;
  energyPenalty: number | null;
  originEnergyUsed: number | null;
  netUsage: number | null;
  netFee: number | null;
  /** base58: TRX_FEE_TOKEN for TRX, else the TRC-20 contract. */
  feeToken: string;
  /** Base units (sun / USDT units) as a decimal string. */
  feeAmount: string;
  callCount: number;
  /** The keys whose signatures went on-chain (recovered, ascending). */
  signers: string[];
  /** Hashed client IP of the public request (null: enterprise hook). */
  clientKey: string | null;
  /**
   * Whether the vault had paid `newVaultPaidOps` sponsored fees when this Op
   * was accepted: picks the failure pool an on-chain failure counts in.
   * Absent on records written before 2026-10 (treated as proven).
   */
  vaultProven: boolean;
  /**
   * S's energy this transaction can burn (the sponsor's energy cap): what an
   * Op counts for in the failure budgets while it is not known to have
   * succeeded, and when its outcome can never be read.
   */
  energyAtStake: number;
  /** The transaction's expiration (unix ms, chain time). */
  txExpiration: number;
  /** Seen succeeding in a block (not yet solidified): no longer at stake. */
  inBlockOk?: boolean;
  /**
   * `failed` because no receipt could be read for the whole polling window
   * (node unreachable) — NOT because the transaction is known to have
   * failed. Counted like a failure until the reconciler reads the receipt.
   */
  outcomeUnknown?: boolean;
  status: 'broadcast' | 'confirmed' | 'failed';
  error?: string;
  createdAt: Date;
  confirmedAt?: Date;
  /** Earlier attempts of this same Op that failed on-chain (S paid). */
  priorFailures?: {
    txid: string;
    at: Date;
    energyUsed: number;
    originEnergyUsed: number | null;
    error: string | null;
  }[];
}

/** Request context the public route knows and the enterprise hook does not. */
export interface BroadcastOptions {
  /** `clientKeyOf(ip)` of the HTTP caller; omitted = no per-client accounting. */
  clientKey?: string | null;
  /**
   * True only for the enterprise hook, which prices its own Ops (its own
   * markup, quoted for a later execution): the fee then only has to cover
   * today's cost. The public route (false, the default) must also pay the
   * relay's quote: its markup and the fee floor.
   */
  trusted?: boolean;
}

export async function acceptAndBroadcast(
  baseRt: TronRuntime,
  req: TronBroadcastRequest,
  opts: BroadcastOptions = {},
): Promise<{ txid: string; confirmation: Promise<void> | null }> {
  if (!req || typeof req !== 'object') refuse('invalid broadcast request');
  // Repeated node reads of this one request are answered from a memo.
  const rt = scopedRuntime(baseRt, 'broadcast');
  const n = rt.network;
  if (n.factory === null || n.implementation === null) {
    refuse(`TRON vaults are not deployed on ${rt.chain} yet`);
  }

  // Structural: derive the vault ourselves, never trust a client vault.
  const cfg = parseVaultConfig(req.signers, req.threshold);
  const vault = deriveVault(n, cfg).address;
  const op = parseOp(req.op);
  try {
    validateOpForVault(op, vault);
  } catch (e) {
    refuse(`invalid op: ${(e as Error).message}`);
  }
  const sigs = parseSignatures(req.signatures, cfg);
  const digest = opDigest(n.chainId, vault, op);
  const digestHex = `0x${bytesToHex(digest)}`;
  let signaturesPacked: Uint8Array;
  let signedBy: string[];
  try {
    signaturesPacked = assembleSignatures(digest, cfg, sigs);
    // The keys whose signatures go on-chain — what failure accounting is
    // keyed by (a key merely listed in the config proves nothing).
    signedBy = unpackSignatures(signaturesPacked).map((sig) =>
      recoverSigner(digest, sig),
    );
  } catch (e) {
    refuse(`signatures rejected: ${(e as Error).message}`);
  }
  const clientKey =
    typeof opts.clientKey === 'string' && /^[0-9a-f]{32}$/.test(opts.clientKey)
      ? opts.clientKey
      : null;

  // Dedupe: an Op already in flight or confirmed returns its txid.
  const { ops } = await rt.collections();
  const existing = await ops.findOne({ digest: digestHex });
  if (existing && existing.status !== 'failed') {
    return { txid: String(existing.txid), confirmation: null };
  }

  requireAvailable(rt);
  await requireNotPaused(rt);

  // Fee recipient, fee token, calls, deadline.
  if (op.fee.recipient !== n.feeCollector) {
    refuse('fee recipient must be the SSP fee collector', 'requote');
  }
  const kind = feeKindOf(op.fee.token, n);
  if (kind === null)
    refuse('fee token must be TRX or the network USDT', 'requote');
  if (op.calls.length > MAX_CALLS) refuse(`at most ${MAX_CALLS} calls`);
  await assertSponsorableCalls(rt, vault, op.calls);
  const nowMs = rt.nowMs();
  const nowS = BigInt(Math.floor(nowMs / 1000));
  if (op.deadline <= nowS + MIN_DEADLINE_MARGIN_S) {
    refuse('Op deadline has passed or is too close', 'requote');
  }
  if (op.deadline > nowS + MAX_DEADLINE_WINDOW_S) {
    refuse('Op deadline is too far in the future');
  }
  if (op.fee.amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    refuse('fee amount out of range');
  }

  // A vault without paid sponsored history gets the lower new-vault cap and
  // falls in the new-vault failure pool (TRX-1: vaults are free). Read
  // before the lock: paid history only grows, so this can only understate
  // it. Read failures refuse (fail closed).
  let proven: boolean;
  try {
    proven = await isProvenVault(rt, vault);
  } catch (e) {
    log.error(
      `[tronSponsor] ${rt.chain}: vault history unavailable: ${(e as Error).message}`,
    );
    refuse(
      'TRON sponsor temporarily unavailable (vault history unavailable); try again later or pay the network fee yourself',
      'defer',
    );
  }

  // Persisted circuit breakers: chain, new vaults, signing keys, client
  // (TRX-1).
  await assertFailureBudget(rt, nowMs, signedBy, clientKey, proven);

  // One acceptance at a time per vault: the daily cap, the failure limit and
  // the in-flight rule below are check-then-insert, and two concurrent
  // requests would otherwise both pass them. A concurrent duplicate of the
  // SAME Op waits here and then gets the winner's txid.
  let token = await tryLockVault(rt, vault);
  let attempt = 0;
  while (token === null) {
    const winner = await ops.findOne({ digest: digestHex });
    if (winner && winner.status !== 'failed') {
      return { txid: String(winner.txid), confirmation: null };
    }
    if (++attempt > VAULT_LOCK_POLLS) {
      refuse(
        'TRON sponsor temporarily unavailable for this vault (another sponsored operation is being processed); retry in a few seconds',
        'defer',
      );
    }
    await lockPause(VAULT_LOCK_POLL_MS);
    token = await tryLockVault(rt, vault);
  }
  const held = token;
  let released = false;
  // The lock expires VAULT_LOCK_TTL_MS after it was taken (a crashed holder
  // must not block the vault for ever), but an acceptance is a chain of node
  // calls with 15 s timeouts and can take longer than any fixed TTL on a
  // degraded node. `stillHeld` extends OUR lock atomically and reports
  // whether we still own it; acceptLocked calls it before every step that
  // matters and stops if the lock was lost, so a second acceptance for the
  // vault can never run next to this one. The whole acceptance is also
  // bounded in wall-clock time.
  const acceptanceStartedMs = Date.now();
  const stillHeld = async (): Promise<void> => {
    if (Date.now() - acceptanceStartedMs > MAX_ACCEPTANCE_MS) {
      refuse(
        'TRON sponsor temporarily unavailable (the operation took too long to check); retry in a few seconds',
        'defer',
      );
    }
    let renewed: boolean;
    try {
      renewed = await renewVaultLock(rt, vault, held);
    } catch (e) {
      log.error(
        `[tronSponsor] ${rt.chain}: vault lock renewal failed for ${vault}: ${(e as Error).message}`,
      );
      renewed = false;
    }
    if (!renewed) {
      released = true; // not ours any more: never delete the new holder's
      refuse(
        'TRON sponsor temporarily unavailable for this vault (its lock was lost while the operation was being checked); retry in a few seconds',
        'defer',
      );
    }
  };
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    await unlockVault(rt, vault, held).catch((e) =>
      log.warn(
        `[tronSponsor] ${rt.chain}: vault lock release failed for ${vault}: ${(e as Error).message}`,
      ),
    );
  };
  try {
    return await acceptLocked(rt, {
      cfg,
      vault,
      op,
      digestHex,
      signaturesPacked,
      signedBy,
      clientKey,
      proven,
      kind,
      release,
      stillHeld,
      trusted: opts.trusted === true,
      baseRt,
    });
  } finally {
    if (!released) await release();
  }
}

// ---------------------------------------------------------------------------
// Per-vault lock, failure accounting
// ---------------------------------------------------------------------------

const lockPause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Take the vault's acceptance lock: a unique (chain, vault, 'broadcast-lock')
 * document in the reservations collection, whose TTL index also reaps a lock
 * a crashed holder left behind. Returns the holder token, or null when busy.
 */
async function tryLockVault(
  rt: TronRuntime,
  vault: string,
): Promise<string | null> {
  const { reservations } = await rt.collections();
  const now = rt.nowMs();
  const token = randomBytes(16).toString('hex');
  const key = { chain: rt.chain, vault, nonce: VAULT_LOCK_NONCE };
  const fields = {
    source: 'lock',
    token,
    createdAt: new Date(now),
    expiresAt: new Date(now + VAULT_LOCK_TTL_MS),
  };
  try {
    await reservations.insertOne({ ...key, ...fields });
    return token;
  } catch (e) {
    if (!isDuplicateKeyError(e)) throw e;
  }
  // The holder crashed: take over its expired lock (atomically).
  const stale = await reservations.findOneAndUpdate(
    { ...key, expiresAt: { $lte: new Date(now) } },
    { $set: fields },
  );
  return stale ? token : null;
}

/**
 * Extend OUR lock by a full TTL. False when it is no longer ours (it expired
 * and another request took it over): the caller must stop.
 */
async function renewVaultLock(
  rt: TronRuntime,
  vault: string,
  token: string,
): Promise<boolean> {
  const { reservations } = await rt.collections();
  const now = rt.nowMs();
  const mine = await reservations.findOneAndUpdate(
    {
      chain: rt.chain,
      vault,
      nonce: VAULT_LOCK_NONCE,
      token,
      expiresAt: { $gt: new Date(now) },
    },
    { $set: { expiresAt: new Date(now + VAULT_LOCK_TTL_MS) } },
  );
  return !!mine;
}

async function unlockVault(
  rt: TronRuntime,
  vault: string,
  token: string,
): Promise<void> {
  const { reservations } = await rt.collections();
  await reservations.deleteOne({
    chain: rt.chain,
    vault,
    nonce: VAULT_LOCK_NONCE,
    token,
  });
}

/**
 * Whether a broadcast transaction is in a block (not necessarily solidified).
 * Fails closed: an unreachable node counts as "not yet".
 */
async function isInBlock(rt: TronRuntime, txid: string): Promise<boolean> {
  try {
    return (await rt.client.getTransactionInfo(txid)) !== null;
  } catch {
    return false;
  }
}

/**
 * The relay cannot prevent every revert: the vault's owner can race a
 * self-paid Op that spends the funds a call needs, or deploy code (CREATE2)
 * at a TRX recipient between the simulation and the block — and S pays the
 * energy of every call before the one that reverts (TRX-1). Every on-chain
 * failure is therefore persisted as a failure event (reservations
 * collection, 24 h TTL; shared by every relay process and kept across
 * restarts) and bounds what such attacks cost:
 *  - two hourly energy pools, so that cheap fresh vaults cannot stop
 *    everyone's sponsorship (the chain-wide breaker used to count every
 *    failure, and a handful of free vaults, keys and IPs could trip it):
 *    - new-vault pool: failures of Ops whose vault was unproven when
 *      accepted (`proven: false` on the event). Over
 *      `maxNewVaultFailedEnergyPerHour` in the rolling hour, only UNPROVEN
 *      vaults are refused; proven vaults keep being sponsored;
 *    - chain-wide pool: every other failure (proven vaults, and events
 *      recorded before 2026-10 that carry no `proven` flag — counted here,
 *      fail closed). Over `maxFailedEnergyPerHour` in the rolling hour AND
 *      from ≥ MIN_VAULTS_FOR_CHAIN_BREAKER distinct vaults, every broadcast
 *      on the chain is refused. With `maxNewVaultFailedEnergyPerHour` 0
 *      there is no separate pool: new-vault failures count here too;
 *  - per signing key: failures of Ops this key actually signed, 24 h;
 *  - per client: failures of Ops this (hashed) client IP submitted, 24 h;
 *  - per vault: see acceptLocked.
 * Any error reading the events refuses sponsorship (fail closed).
 */
async function assertFailureBudget(
  rt: TronRuntime,
  nowMs: number,
  signedBy: readonly string[],
  clientKey: string | null,
  /** Whether the vault of this request is proven (isProvenVault). */
  proven: boolean,
  /**
   * False (before the vault lock): recorded failures only — a cheap early
   * refusal. True (after this Op's own record is inserted, before it is
   * broadcast): ALSO everything that is broadcast but not yet seen
   * succeeding in a block, this Op included, at the energy it puts at stake.
   * Failure events only exist seconds after a transaction is in a block, so
   * without this a burst of N concurrent Ops would all pass limits that the
   * first failure then shows were exceeded N times over. Insert-then-sum: of
   * any two racing Ops at least the later reader sees both.
   */
  inFlightOf: { vault: string; digest: string } | null = null,
): Promise<void> {
  const withInFlight = inFlightOf !== null;
  let events: Document[];
  let unsettled: Document[] = [];
  try {
    const { reservations, ops } = await rt.collections();
    events = await reservations
      .find({
        chain: rt.chain,
        vault: FAILURE_EVENT_VAULT,
        expiresAt: { $gt: new Date(nowMs) },
      })
      .limit(MAX_FAILURE_EVENTS_READ)
      .toArray();
    if (withInFlight) {
      unsettled = (
        await ops
          .find({ chain: rt.chain, status: 'broadcast' })
          .limit(MAX_FAILURE_EVENTS_READ)
          .toArray()
      ).filter((d) => d.inBlockOk !== true);
    }
  } catch (e) {
    log.error(
      `[tronSponsor] ${rt.chain}: failure accounting unavailable: ${(e as Error).message}`,
    );
    refuse(
      'TRON sponsor temporarily unavailable (failure accounting unavailable); try again later or pay the network fee yourself',
      'defer',
    );
  }
  if (
    events.length >= MAX_FAILURE_EVENTS_READ ||
    unsettled.length >= MAX_FAILURE_EVENTS_READ
  ) {
    log.error(
      `[tronSponsor] ${rt.chain}: circuit breaker OPEN — ${events.length}+ on-chain failures in 24 h`,
    );
    refuse(
      'TRON sponsor temporarily unavailable (too many sponsored transactions failed on-chain recently); try again later or pay the network fee yourself',
      'defer',
    );
  }
  const hourAgo = nowMs - 3_600_000;
  const dayAgo = nowMs - FAILURE_EVENT_TTL_MS;
  const separateNewPool = rt.maxNewVaultFailedEnergyPerHour > 0;
  let burned = 0;
  let burnedNew = 0;
  const chainVaults = new Set<string>();
  let bySigner = 0;
  let byClient = 0;
  const mine = new Set(signedBy);
  for (const ev of events) {
    const at = typeof ev.atMs === 'number' ? ev.atMs : NaN;
    if (!Number.isFinite(at) || at <= dayAgo) continue;
    if (at > hourAgo && typeof ev.energy === 'number' && ev.energy > 0) {
      if (separateNewPool && ev.proven === false) {
        burnedNew += ev.energy;
      } else {
        burned += ev.energy;
        // An event without its vault counts as a vault of its own (it can
        // only make the breaker trip sooner).
        chainVaults.add(
          typeof ev.opVault === 'string' && ev.opVault !== ''
            ? ev.opVault
            : `#${String(ev.nonce)}`,
        );
      }
    }
    if (
      Array.isArray(ev.signers) &&
      (ev.signers as unknown[]).some(
        (x) => typeof x === 'string' && mine.has(x),
      )
    ) {
      bySigner++;
    }
    if (clientKey !== null && ev.clientKey === clientKey) byClient++;
  }
  if (withInFlight) {
    // Not yet known to have succeeded: counted as if it will fail, at the
    // energy it can cost S (a record without the figure: the launch cap).
    // "Others" are what was already there: one Op alone is never refused
    // for its own stake, and its own vault does not count toward the
    // distinct-vault rule of the chain-wide breaker (which must stay
    // expensive to trip: ≥ 3 OTHER vaults failed or at stake).
    let othersNew = burnedNew;
    const otherChainVaults = new Set(chainVaults);
    otherChainVaults.delete(inFlightOf.vault);
    for (const d of unsettled) {
      const own = d.digest === inFlightOf.digest;
      const stake =
        typeof d.energyAtStake === 'number' && d.energyAtStake > 0
          ? d.energyAtStake
          : Number(MAX_SPONSORED_ENERGY);
      if (separateNewPool && d.vaultProven === false) {
        burnedNew += stake;
        if (!own) othersNew += stake;
      } else {
        burned += stake;
        if (!own && String(d.vault) !== inFlightOf.vault) {
          otherChainVaults.add(String(d.vault));
        }
      }
      if (
        Array.isArray(d.signers) &&
        (d.signers as unknown[]).some(
          (x) => typeof x === 'string' && mine.has(x),
        )
      ) {
        bySigner++;
      }
      if (clientKey !== null && d.clientKey === clientKey) byClient++;
    }
    // This Op is in every figure, so the limits are "may not exceed".
    const over =
      (rt.maxFailedEnergyPerHour > 0 &&
        burned > rt.maxFailedEnergyPerHour &&
        otherChainVaults.size >= MIN_VAULTS_FOR_CHAIN_BREAKER) ||
      (!proven &&
        separateNewPool &&
        othersNew > 0 &&
        burnedNew > rt.maxNewVaultFailedEnergyPerHour) ||
      bySigner > MAX_ONCHAIN_FAILURES_PER_SIGNER_PER_DAY ||
      (clientKey !== null &&
        byClient > MAX_ONCHAIN_FAILURES_PER_CLIENT_PER_DAY);
    if (over) {
      log.warn(
        `[tronSponsor] ${rt.chain}: refusing a broadcast on in-flight exposure (failed + unconfirmed: chain ${burned}/${rt.maxFailedEnergyPerHour} energy over ${otherChainVaults.size} other vaults, new vaults ${burnedNew}/${rt.maxNewVaultFailedEnergyPerHour}, this signer ${bySigner}, this client ${byClient})`,
      );
      refuse(
        `${IN_FLIGHT_BUSY} (too many sponsored operations are waiting for confirmation); retry in a few seconds`,
        'defer',
      );
    }
    return;
  }
  if (
    rt.maxFailedEnergyPerHour > 0 &&
    burned >= rt.maxFailedEnergyPerHour &&
    chainVaults.size >= MIN_VAULTS_FOR_CHAIN_BREAKER
  ) {
    log.error(
      `[tronSponsor] ${rt.chain}: circuit breaker OPEN — failed sponsored transactions of ${chainVaults.size} vaults burned ${burned} energy in the last hour (budget ${rt.maxFailedEnergyPerHour}); refusing broadcasts`,
    );
    refuse(
      'TRON sponsor temporarily unavailable (too many sponsored transactions failed on-chain recently); try again later or pay the network fee yourself',
      'defer',
    );
  }
  if (
    !proven &&
    separateNewPool &&
    burnedNew >= rt.maxNewVaultFailedEnergyPerHour
  ) {
    log.error(
      `[tronSponsor] ${rt.chain}: new-vault breaker OPEN — failed sponsored transactions of new vaults burned ${burnedNew} energy in the last hour (budget ${rt.maxNewVaultFailedEnergyPerHour}); refusing vaults without paid sponsored history`,
    );
    refuse(
      `TRON sponsor temporarily unavailable for new vaults (too many sponsored transactions of new vaults failed on-chain recently); vaults that have paid ${rt.newVaultPaidOps} sponsored fees are not affected. Try again later or pay the network fee yourself`,
      'defer',
    );
  }
  if (bySigner >= MAX_ONCHAIN_FAILURES_PER_SIGNER_PER_DAY) {
    refuse(
      `sponsored operations signed by a key of this operation failed on-chain ${bySigner} times in the last 24 h, so sponsorship is paused for it; pay the network fee yourself or try again later`,
      'defer',
    );
  }
  if (byClient >= MAX_ONCHAIN_FAILURES_PER_CLIENT_PER_DAY) {
    refuse(
      `sponsored operations from this client failed on-chain ${byClient} times in the last 24 h, so sponsorship is paused; pay the network fee yourself or try again later`,
      'defer',
    );
  }
}

/** S's share of a failed receipt (all of it: consume_user_resource_percent 0). */
function failureEnergy(info: {
  originEnergyUsage: bigint;
  energyUsageTotal: bigint;
}): number {
  return Number(
    info.originEnergyUsage > 0n
      ? info.originEnergyUsage
      : info.energyUsageTotal,
  );
}

/**
 * Persist one on-chain failure of a sponsored transaction (idempotent per
 * txid: the unique (chain, vault, nonce) index with nonce = txid), attributed
 * to the vault, the keys that signed it and the hashed client from its
 * record — a poller that resumes after a restart attributes it the same way.
 * Never throws (it runs in the poller); a write failure is logged.
 */
async function recordOnchainFailure(
  rt: TronRuntime,
  txid: string,
  digestHex: string,
  energy: number,
): Promise<void> {
  if (!Number.isFinite(energy) || energy <= 0) return;
  try {
    const { ops, reservations } = await rt.collections();
    const rec = await ops.findOne({ digest: digestHex });
    const now = rt.nowMs();
    await reservations.insertOne({
      chain: rt.chain,
      vault: FAILURE_EVENT_VAULT,
      nonce: txid,
      source: 'failure',
      energy,
      opVault: typeof rec?.vault === 'string' ? rec.vault : null,
      signers: Array.isArray(rec?.signers)
        ? (rec.signers as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          )
        : [],
      clientKey: typeof rec?.clientKey === 'string' ? rec.clientKey : null,
      // The failure pool (assertFailureBudget): only a record that says its
      // vault was unproven lands in the new-vault pool; a missing record or
      // flag counts chain-wide (fail closed).
      proven: rec?.vaultProven !== false,
      atMs: now,
      createdAt: new Date(now),
      expiresAt: new Date(now + FAILURE_EVENT_TTL_MS),
    });
  } catch (e) {
    if (isDuplicateKeyError(e)) return; // already counted (head + solidified)
    log.error(
      `[tronSponsor] ${rt.chain}: could not record the on-chain failure of ${txid}: ${(e as Error).message}`,
    );
  }
}

/**
 * Whether the vault has paid enough sponsored fees to get the full launch
 * cap (see DEFAULT_NEW_VAULT_MAX_SPONSORED_ENERGY). Throws on a read error.
 */
async function isProvenVault(rt: TronRuntime, vault: string): Promise<boolean> {
  if (rt.newVaultPaidOps <= 0) return true;
  const { ops } = await rt.collections();
  const confirmed = await ops
    .find({ chain: rt.chain, vault, status: 'confirmed' })
    .limit(rt.newVaultPaidOps * 4 + 16)
    .toArray();
  const paid = confirmed.filter(
    (d) => typeof d.feeAmount === 'string' && /^[1-9][0-9]*$/.test(d.feeAmount),
  ).length;
  return paid >= rt.newVaultPaidOps;
}

/** Hash of a client IP for the per-client breaker (raw IPs are never stored). */
export function clientKeyOf(ip: string | null | undefined): string | null {
  if (typeof ip !== 'string' || ip === '' || ip === 'unknown') return null;
  return createHash('sha256')
    .update(`ssp-tron-client:${ip}`)
    .digest('hex')
    .slice(0, 32);
}

/** Failures that executed on-chain (a receipt, not a refusal or expiry). */
function onchainFailuresSince(docs: Document[], cutoffMs: number): number {
  let n = 0;
  for (const d of docs) {
    // An outcome that could not be read counts like a failure (fail closed).
    if (
      d.status === 'failed' &&
      (typeof d.energyUsed === 'number' || d.outcomeUnknown === true)
    ) {
      n++;
    }
    if (Array.isArray(d.priorFailures)) {
      for (const f of d.priorFailures as { at?: unknown }[]) {
        const at = new Date(f?.at as string | number | Date).getTime();
        if (Number.isFinite(at) && at >= cutoffMs) n++;
      }
    }
  }
  return n;
}

/** Everything after the per-vault lock (see acceptAndBroadcast). */
async function acceptLocked(
  rt: TronRuntime,
  p: {
    cfg: VaultConfig;
    vault: string;
    op: Op;
    digestHex: string;
    signaturesPacked: Uint8Array;
    signedBy: string[];
    clientKey: string | null;
    /** isProvenVault at acceptance (read in acceptAndBroadcast). */
    proven: boolean;
    kind: FeeKind;
    /** Releases the vault lock once the record makes this Op visible. */
    release: () => Promise<void>;
    /** Extends the vault lock; refuses when it was lost or time is up. */
    stillHeld: () => Promise<void>;
    /** The enterprise hook (prices its own Ops). */
    trusted: boolean;
    /** The unscoped runtime, for the long-running confirmation poller. */
    baseRt: TronRuntime;
  },
): Promise<{ txid: string; confirmation: Promise<void> | null }> {
  const { cfg, vault, op, digestHex, signaturesPacked, kind, proven } = p;
  const n = rt.network;
  const sponsor = n.sponsor!;
  const { ops } = await rt.collections();
  const nowMs = rt.nowMs();

  // Re-read under the lock: a concurrent request may have finished this Op.
  const existing = await ops.findOne({ digest: digestHex });
  if (existing && existing.status !== 'failed') {
    return { txid: String(existing.txid), confirmation: null };
  }

  // A vault without paid sponsored history gets the lower new-vault cap,
  // scaled by the signatures it verifies (TRX-1: vaults are free).
  const energyCeiling = proven
    ? MAX_SPONSORED_ENERGY
    : newVaultEnergyCap(rt.newVaultMaxSponsoredEnergy, cfg.threshold);

  // Launch cap per vault.
  const dayAgo = new Date(nowMs - 86_400_000);
  if (rt.maxOpsPerVaultPerDay > 0) {
    const recent = await ops.countDocuments({
      chain: rt.chain,
      vault,
      createdAt: { $gte: dayAgo },
    });
    if (recent >= rt.maxOpsPerVaultPerDay) {
      refuse('daily sponsored-operation limit reached for this vault', 'defer');
    }
  }

  // A vault whose sponsored Ops keep failing on-chain stops being sponsored.
  const lastDay = await ops
    .find({ chain: rt.chain, vault, createdAt: { $gte: dayAgo } })
    .limit(500)
    .toArray();
  const failures = onchainFailuresSince(lastDay, dayAgo.getTime());
  if (failures >= MAX_ONCHAIN_FAILURES_PER_VAULT_PER_DAY) {
    refuse(
      `sponsored operations of this vault failed on-chain ${failures} times in the last 24 h, so sponsorship is paused for it; pay the network fee yourself or try again later`,
      'defer',
    );
  }

  // In-flight bound. Every Op is simulated against the CURRENT state, so two
  // Ops of one vault broadcast together can each simulate fine and still
  // collide on-chain (same nonce, or together more than the balance); the
  // loser reverts and S pays for the revert. Refuse a second Op with the same
  // nonce outright, and admit the next Op of a vault only once the previous
  // one is in a block (its effects are then in the state simulations see).
  const inFlight = await ops
    .find({
      chain: rt.chain,
      vault,
      status: 'broadcast',
      createdAt: { $gte: new Date(nowMs - IN_FLIGHT_WINDOW_MS) },
    })
    .toArray();
  if (inFlight.some((r) => String(r.nonce) === op.nonce.toString())) {
    refuse('another Op with this nonce is already being broadcast', 'defer');
  }
  let pending = 0;
  for (const r of inFlight) {
    const created = new Date(r.createdAt).getTime();
    if (created < nowMs - PENDING_INCLUSION_WINDOW_MS) continue; // expired
    if (!(await isInBlock(rt, String(r.txid)))) pending++;
  }
  if (pending >= MAX_IN_FLIGHT_PER_VAULT) {
    refuse(
      'too many unconfirmed sponsored operations for this vault; wait a few seconds for the previous one to reach a block',
      'defer',
    );
  }

  // Nonce unused on-chain (a not-yet-deployed vault has used none).
  const deployed = await rt.client.hasCode(vault);
  if (deployed && (await rt.client.isNonceUsed(vault, op.nonce))) {
    refuse('Op nonce is already used');
  }

  // Sponsor sanity: S pays everything only with percent 0.
  const meta = await sponsorMeta(rt);
  if (meta.consumeUserResourcePercent !== 0n) {
    refuse(
      'TRON sponsor misconfigured (consume_user_resource_percent is not 0)',
      'defer',
    );
  }
  if (meta.originEnergyLimit <= 0n) {
    refuse('TRON sponsor misconfigured (origin_energy_limit is 0)', 'defer');
  }

  // Relayer (bandwidth pre-check), then the full simulation from it.
  const estBytes = executeBandwidthBytes({
    owner: rt.relayers[0].address,
    sponsor,
    config: cfg,
    op,
    nowMs: BigInt(nowMs),
  });
  const relayer = await pickRelayer(rt, estBytes);
  await p.stillHeld();
  // Simulate with the largest cap we would ever sponsor; the broadcast then
  // caps the vault call at ~1.25x what the simulation used, so an Op that
  // diverges on-chain (a recipient that gains code, a racing Op) costs S at
  // most that, never its whole origin_energy_limit (the TVM forwards ALL
  // remaining energy on a CALL).
  const calldata = encodeSponsorExecute({
    signersPacked: packSigners(cfg.signers),
    threshold: cfg.threshold,
    op,
    signaturesPacked,
    energyCap: MAX_SPONSORED_ENERGY,
  });
  const sim = await rt.client.triggerConstant({
    owner: relayer.address,
    contract: sponsor,
    data: calldata,
  });
  // `sim.ok` is false on ret[0].ret === 'FAILED', a result message or a
  // missing result.result: a reverting simulation still says result: true.
  if (!sim.ok)
    refuse(`simulation failed: ${simulationFailure(sim).message}`, 'defer');
  const energy = sim.energyUsed;
  if (energy <= 0n) refuse('simulation returned no energy usage', 'defer');

  // Build and sign now so the cost uses the exact bandwidth.
  const block = await rt.client.getNowBlock();
  const expiration = block.timestamp + TX_EXPIRATION_MS;
  // The transaction can be included until `expiration` (chain time): the Op
  // must still be valid then, or it may revert Expired on S's energy. The
  // earlier check uses the relay clock, which can lag the chain.
  if (op.deadline * 1000n < expiration) {
    refuse(
      'Op deadline has passed or is too close (it must outlast the transaction expiry)',
      'requote',
    );
  }
  let timestamp = BigInt(nowMs);
  if (timestamp >= expiration) timestamp = block.timestamp;
  // ≤ 1.25 × the vault's ceiling: an unproven vault never puts more than
  // ~1.25 × its lower cap of S's energy at stake.
  const energyCap = broadcastEnergyCap(
    energy,
    proven ? MAX_SPONSORED_ENERGY : (energyCeiling * 5n + 3n) / 4n,
  );
  const raw = buildExecuteTransaction({
    owner: relayer.address,
    target: sponsor,
    config: cfg,
    op,
    signaturesPacked,
    feeLimit: 0n, // omitted: the relayer can never burn TRX for energy
    energyCap,
    ref: block.ref,
    expiration,
    timestamp,
  });
  const signed = await signTransaction(raw, relayer.signer);
  const txHex = serializeTransaction(signed);
  const txid = txidHex(raw);
  const bandwidthBytes = signedTxBandwidthBytes(txHex);

  // fee ≥ cost now, NO markup: the floor under every sponsored Op.
  const rates = rt.rates();
  let minFee: bigint;
  try {
    minFee = minimumFee({
      token: kind,
      energy,
      bandwidthBytes,
      energyPriceSun: rt.energyPriceSun,
      rates,
    });
  } catch (e) {
    refuse(
      `cannot price a ${kind} fee right now: ${(e as Error).message}`,
      'defer',
    );
  }
  if (op.fee.amount < minFee) {
    refuse(
      `fee ${op.fee.amount} is below the current cost ${minFee} (${energy} energy, ${bandwidthBytes} bytes); request a new quote`,
      'requote',
    );
  }

  const onRecord = await quoteOnRecord(
    rt,
    vault,
    op.nonce,
    kind,
    callsShapeKey(op.calls),
  );

  // The public route must also pay the relay's PRICE, not just its cost:
  // the fee the relay quoted for this Op (markup and floor included) or,
  // with no quote on record for these calls, what it would quote now. A
  // client that signs its own, lower fee is otherwise sponsored at cost. The
  // enterprise hook prices its own Ops (its own markup) and is not held to
  // the consumer price.
  if (!p.trusted) {
    let price = onRecord.fee;
    if (price === null) {
      try {
        price = priceFee({
          token: kind,
          energy,
          bandwidthBytes,
          energyPriceSun: rt.energyPriceSun,
          markup: rt.defaultMarkup,
          rates,
        });
      } catch (e) {
        refuse(
          `cannot price a ${kind} fee right now: ${(e as Error).message}`,
          'defer',
        );
      }
    }
    if (op.fee.amount < price) {
      refuse(
        `fee ${op.fee.amount} is below the sponsored price ${price}; request a new quote`,
        'requote',
      );
    }
  }

  // Energy caps: quote × 1.25, launch cap, origin_energy_limit.
  let quoted = onRecord.energy;
  if (quoted === null) {
    log.warn(
      `[tronSponsor] ${rt.chain}: no quote on record for ${vault} nonce ${op.nonce} and these calls; re-estimating`,
    );
    const est = await estimateOpEnergy(rt, {
      vault,
      deployed,
      threshold: cfg.threshold,
      calls: op.calls,
      coldNonceWord: await isColdNonceWord(rt, vault, deployed, op.nonce),
      usdtBalance:
        kind === 'USDT' ? await trc20BalanceOrZero(rt, n.usdt!, vault) : 0n,
    });
    quoted = kind === 'TRX' ? est.trx : est.usdt;
  }
  if (energy * QUOTE_TOLERANCE_DEN > quoted * QUOTE_TOLERANCE_NUM) {
    refuse(
      `simulated energy ${energy} exceeds the quoted ${quoted} by more than 25%; request a new quote`,
      'requote',
    );
  }
  if (energy > MAX_SPONSORED_ENERGY) {
    refuse(
      `simulated energy ${energy} exceeds the ${MAX_SPONSORED_ENERGY} cap`,
    );
  }
  if (energy > meta.originEnergyLimit) {
    refuse(
      `simulated energy ${energy} exceeds the sponsor's origin_energy_limit ${meta.originEnergyLimit}`,
    );
  }
  if (energy > energyCeiling) {
    refuse(
      `simulated energy ${energy} exceeds the ${energyCeiling} cap for a vault that has not yet paid ${rt.newVaultPaidOps} sponsored fees; split the operation or pay the network fee yourself`,
    );
  }

  // S must have the energy now (fee_limit 0: a shortfall would fail the tx
  // OUT_OF_ENERGY and S's partial energy would be lost).
  await ensureSponsorEnergy(rt, meta.origin, energy, digestHex);

  // The lock must still be ours when the record goes in.
  await p.stillHeld();

  // Record first: the unique digest index is the concurrency lock.
  const record: SponsoredOpRecord = {
    txid,
    digest: digestHex,
    chain: rt.chain,
    vault,
    nonce: op.nonce.toString(),
    relayer: relayer.address,
    energyUsed: null,
    energyPenalty: null,
    originEnergyUsed: null,
    netUsage: null,
    netFee: null,
    feeToken: op.fee.token,
    feeAmount: op.fee.amount.toString(),
    callCount: op.calls.length,
    signers: [...p.signedBy],
    clientKey: p.clientKey,
    vaultProven: proven,
    energyAtStake: Number(energyCap),
    txExpiration: Number(expiration),
    status: 'broadcast',
    createdAt: new Date(nowMs),
  };
  // Insert-then-check, so two Ops that only collided with each other may
  // BOTH be refused: each then withdraws its record, backs off (randomised)
  // and places it again, like the energy commitments do.
  for (let placing = 0; ; placing++) {
    if (existing && existing.status === 'failed') {
      // Retrying a failed Op reuses its record (unique digest). Keep the
      // evidence of an attempt that failed ON-CHAIN (S paid for it): the
      // per-vault failure limit and the audit trail both need it.
      const prior = (
        Array.isArray(existing.priorFailures) ? existing.priorFailures : []
      ) as Record<string, unknown>[];
      const unknownOutcome = existing.outcomeUnknown === true;
      const priorFailures =
        typeof existing.energyUsed === 'number' || unknownOutcome
          ? [
              ...prior,
              {
                txid: String(existing.txid),
                at: existing.createdAt,
                energyUsed:
                  typeof existing.energyUsed === 'number'
                    ? existing.energyUsed
                    : typeof existing.energyAtStake === 'number'
                      ? existing.energyAtStake
                      : 0,
                originEnergyUsed: existing.originEnergyUsed ?? null,
                error: existing.error ?? null,
              },
            ].slice(-MAX_PRIOR_FAILURES_KEPT)
          : prior;
      const claimed = await ops.findOneAndUpdate(
        { digest: digestHex, status: 'failed', txid: existing.txid },
        {
          $set: {
            ...record,
            ...(priorFailures.length > 0 ? { priorFailures } : {}),
          },
          $unset: {
            error: '',
            confirmedAt: '',
            inBlockOk: '',
            outcomeUnknown: '',
          },
        },
      );
      if (!claimed) {
        const winner = await ops.findOne({ digest: digestHex });
        if (winner) return { txid: String(winner.txid), confirmation: null };
        refuse('concurrent broadcast of the same Op; retry', 'defer');
      }
    } else {
      try {
        await ops.insertOne({ ...record });
      } catch (e) {
        if (!isDuplicateKeyError(e)) throw e;
        const winner = await ops.findOne({ digest: digestHex });
        return { txid: String(winner?.txid ?? txid), confirmation: null };
      }
    }
    // With the record in place (visible to every other acceptance), re-check
    // the failure budgets INCLUDING everything broadcast but not yet seen
    // succeeding — this Op too. A refusal takes the record back out.
    try {
      await assertFailureBudget(
        rt,
        rt.nowMs(),
        p.signedBy,
        p.clientKey,
        proven,
        {
          vault,
          digest: digestHex,
        },
      );
    } catch (e) {
      const undo =
        existing && existing.status === 'failed'
          ? ops.updateOne(
              { digest: digestHex, txid, status: 'broadcast' },
              {
                $set: {
                  status: 'failed',
                  txid: existing.txid,
                  createdAt: existing.createdAt,
                  energyUsed: existing.energyUsed ?? null,
                  originEnergyUsed: existing.originEnergyUsed ?? null,
                  ...(existing.error !== undefined
                    ? { error: existing.error }
                    : {}),
                  ...(existing.outcomeUnknown === true
                    ? { outcomeUnknown: true }
                    : {}),
                  // The claim above filed the old attempt under priorFailures:
                  // put the list back so it is not counted twice.
                  priorFailures: Array.isArray(existing.priorFailures)
                    ? existing.priorFailures
                    : [],
                },
              },
            )
          : ops.deleteOne({ digest: digestHex, txid, status: 'broadcast' });
      await undo.catch((err: unknown) =>
        log.error(
          `[tronSponsor] ${rt.chain}: could not withdraw the record of a refused Op ${digestHex}: ${(err as Error).message}`,
        ),
      );
      if (
        e instanceof TronSponsorRefusal &&
        e.message.startsWith(IN_FLIGHT_BUSY) &&
        placing < COMMIT_RETRIES
      ) {
        await lockPause(25 + Math.floor(Math.random() * 100));
        await p.stillHeld();
        continue;
      }
      throw e;
    }
    break;
  }
  // The 'broadcast' record now holds the vault's in-flight slot.
  await p.release();

  try {
    const res = await rt.client.broadcastHex(txHex);
    if (res.txid !== '' && res.txid.toLowerCase() !== txid) {
      await ops.updateOne(
        { digest: digestHex, txid },
        { $set: { status: 'failed', error: `node returned txid ${res.txid}` } },
      );
      refuse('node returned a different txid than the one signed', 'defer');
    }
  } catch (e) {
    if (e instanceof TronSponsorRefusal) throw e;
    if (isTronMultisigError(e, 'BROADCAST_FAILED')) {
      if (!/DUP_TRANSACTION/.test(e.message)) {
        await ops.updateOne(
          { digest: digestHex, txid },
          { $set: { status: 'failed', error: e.message } },
        );
        throw new Error(`TRON broadcast refused: ${e.message}`, { cause: e });
      }
      // Same bytes already in the pool: that is our transaction.
    } else {
      // Transport failure: the node may have accepted it. Keep the record in
      // 'broadcast' and let the poller settle it; a retry returns this txid.
      confirmSponsoredTx(p.baseRt, txid, digestHex).catch((err) =>
        log.error(err),
      );
      throw new Error(
        `TRON broadcast outcome unknown for ${txid}: ${(e as Error).message}`,
        { cause: e },
      );
    }
  }
  log.info(
    `[tronSponsor] ${rt.chain} broadcast ${txid} vault=${vault} nonce=${op.nonce} relayer=${relayer.address} energy=${energy} fee=${op.fee.amount} ${kind}`,
  );
  const confirmation = confirmSponsoredTx(p.baseRt, txid, digestHex);
  return { txid, confirmation };
}

function toSafeNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^[0-9]+$/.test(v)) {
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

type TxInfo = NonNullable<
  Awaited<ReturnType<TronHttpClient['getTransactionInfo']>>
>;

/** Mongo writes of the poller are retried: a blip must not lose a receipt. */
async function dbRetry<T>(rt: TronRuntime, f: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      return await f();
    } catch (e) {
      last = e;
      await rt.sleep(1_000 * 2 ** i);
    }
  }
  throw last;
}

/** Write a solidified receipt to the Op's record (only if `filter` matches). */
async function writeReceipt(
  rt: TronRuntime,
  txid: string,
  digestHex: string,
  info: TxInfo,
  filter: Document,
  failureNoted: boolean,
): Promise<void> {
  const { ops, reservations } = await rt.collections();
  const receipt = (info.raw.receipt ?? {}) as Record<string, unknown>;
  const receiptFields = {
    energyUsed: Number(info.energyUsageTotal),
    energyPenalty: toSafeNumber(receipt.energy_penalty_total) ?? 0,
    originEnergyUsed: Number(info.originEnergyUsage),
    netUsage: Number(info.netUsage),
    netFee: Number(info.netFee),
  };
  if (info.energyFee > 0n) {
    log.warn(
      `[tronSponsor] ${rt.chain} ${txid}: energy_fee ${info.energyFee} sun was burned — S did not cover the whole transaction`,
    );
  }
  if (info.result === 'SUCCESS') {
    await dbRetry(rt, () =>
      ops.updateOne(
        { digest: digestHex, txid, ...filter },
        {
          $set: {
            ...receiptFields,
            status: 'confirmed',
            inBlockOk: true,
            confirmedAt: new Date(rt.nowMs()),
          },
          $unset: { error: '', outcomeUnknown: '' },
        },
      ),
    );
    // A conservative "unknown outcome" failure event of this transaction is
    // withdrawn now that it is known to have succeeded.
    await reservations
      .deleteOne({ chain: rt.chain, vault: FAILURE_EVENT_VAULT, nonce: txid })
      .catch(() => undefined);
    log.info(`[tronSponsor] ${rt.chain} confirmed ${txid}`);
    return;
  }
  const why =
    info.revert && info.revert.kind === 'custom'
      ? `: ${info.revert.signature}`
      : info.revert && info.revert.kind === 'error'
        ? `: ${info.revert.message}`
        : info.resMessage
          ? `: ${info.resMessage}`
          : '';
  await dbRetry(rt, () =>
    ops.updateOne(
      { digest: digestHex, txid, ...filter },
      {
        $set: {
          ...receiptFields,
          status: 'failed',
          error: `${info.result}${why}`,
        },
        $unset: { outcomeUnknown: '', inBlockOk: '' },
      },
    ),
  );
  if (!failureNoted) {
    await recordOnchainFailure(rt, txid, digestHex, failureEnergy(info));
  }
  log.warn(
    `[tronSponsor] ${rt.chain} ${txid} failed on-chain: ${info.result}${why}`,
  );
}

/** Pollers running in this process (one per transaction). */
const activePollers = new Set<string>();

/**
 * Poll walletsolidity/gettransactioninfobyid (HTTP only: the proxy's
 * WebSocket path is not dependable, as on Solana) until the transaction is
 * solidified, then record the receipt.
 *
 * The poller never mistakes "the node did not answer" for "the transaction
 * failed" (fail closed):
 *  - a receipt decides the record (confirmed / failed with its energy);
 *  - "never included" is only concluded from the node's own answers: the
 *    SOLIDIFIED head is past the transaction's expiration and the solidified
 *    lookup, read after that head, still does not know it — twice in a row
 *    (the proxy may answer from different nodes). S paid nothing;
 *  - otherwise it keeps polling: `attempts` polls, then `unknownAttempts`
 *    more with a doubling pause (≤ maxIntervalMs). The record stays
 *    'broadcast' meanwhile, which keeps its energy counted in the in-flight
 *    budgets and the vault's slot rules;
 *  - if no receipt could be read at all, the record becomes `failed` with
 *    `outcomeUnknown` and is counted as a FAILURE at the energy it had at
 *    stake (per vault, per signing key, per client, and in its pool). The
 *    reconciler corrects it when the receipt becomes readable.
 * A database error is retried; if it persists the poller stops (logged) with
 * the record still 'broadcast', and the reconciler starts a new poller.
 */
export async function confirmSponsoredTx(
  rt: TronRuntime,
  txid: string,
  digestHex: string,
  attempts: number = rt.confirm.attempts,
): Promise<void> {
  const key = `${rt.chain}:${txid}`;
  if (activePollers.has(key)) return;
  activePollers.add(key);
  try {
    await pollSponsoredTx(rt, txid, digestHex, attempts);
  } finally {
    activePollers.delete(key);
  }
}

async function pollSponsoredTx(
  rt: TronRuntime,
  txid: string,
  digestHex: string,
  attempts: number,
): Promise<void> {
  const { ops } = await rt.collections();
  const rec = await dbRetry(rt, () => ops.findOne({ digest: digestHex, txid }));
  if (!rec || rec.status !== 'broadcast') return; // settled by someone else
  const createdMs = new Date(rec.createdAt).getTime();
  const expirationMs =
    typeof rec.txExpiration === 'number' && rec.txExpiration > 0
      ? rec.txExpiration
      : (Number.isFinite(createdMs) ? createdMs : rt.nowMs()) + 120_000;
  const atStake =
    typeof rec.energyAtStake === 'number' && rec.energyAtStake > 0
      ? rec.energyAtStake
      : Number(MAX_SPONSORED_ENERGY);
  const unknownAttempts = Math.max(
    0,
    rt.confirm.unknownAttempts ?? DEFAULT_UNKNOWN_ATTEMPTS,
  );
  const maxIntervalMs = rt.confirm.maxIntervalMs ?? 60_000;
  // The circuit breaker learns of a failure from the in-block receipt (~3 s)
  // rather than waiting ~1 min for solidification; the record's status is
  // still decided by the solidified receipt only. The failure event is keyed
  // by txid, so seeing it twice (head + solidified, or a resumed poller)
  // counts it once.
  let seenInBlock = false;
  let headOk = false;
  let failureNoted = false;
  let neverIncludedSeen = 0;
  let pause = rt.confirm.intervalMs;
  for (let i = 0; i < attempts + unknownAttempts; i++) {
    if (i >= attempts) pause = Math.min(maxIntervalMs, pause * 2 || 1_000);
    await rt.sleep(pause);
    if (!seenInBlock) {
      try {
        const head = await rt.client.getTransactionInfo(txid);
        if (head !== null) {
          seenInBlock = true;
          if (head.result !== 'SUCCESS') {
            await recordOnchainFailure(
              rt,
              txid,
              digestHex,
              failureEnergy(head),
            );
            failureNoted = true;
          } else {
            headOk = true;
            // Seen succeeding: its energy is no longer at stake.
            await ops
              .updateOne(
                { digest: digestHex, txid, status: 'broadcast' },
                { $set: { inBlockOk: true } },
              )
              .catch(() => undefined);
          }
        }
      } catch {
        // the solidified read below decides
      }
    }
    // Once the transaction can have expired, ask the node how far it has
    // solidified — BEFORE the lookup, so the lookup reflects at least that.
    let solidHeadMs: bigint | null = null;
    if (!seenInBlock && (i >= attempts || rt.nowMs() > expirationMs)) {
      try {
        solidHeadMs = (await rt.client.getNowBlock({ solidified: true }))
          .timestamp;
      } catch {
        solidHeadMs = null;
      }
    }
    let info: TxInfo | null;
    try {
      info = await rt.client.getTransactionInfo(txid, { solidified: true });
    } catch {
      neverIncludedSeen = 0;
      continue;
    }
    if (info !== null) {
      await writeReceipt(
        rt,
        txid,
        digestHex,
        info,
        { status: 'broadcast' },
        failureNoted,
      );
      return;
    }
    if (solidHeadMs !== null && solidHeadMs > BigInt(expirationMs)) {
      neverIncludedSeen++;
      if (neverIncludedSeen >= 2) {
        await dbRetry(rt, () =>
          ops.updateOne(
            { digest: digestHex, txid, status: 'broadcast' },
            {
              $set: {
                status: 'failed',
                error: 'expired or dropped (never included in a block)',
              },
            },
          ),
        );
        log.warn(
          `[tronSponsor] ${rt.chain} ${txid} expired without being included`,
        );
        return;
      }
    } else {
      neverIncludedSeen = 0;
    }
  }
  // No receipt and no proof that it was never included: the outcome is
  // UNKNOWN. Fail closed: count it as a failure at the energy at stake.
  const polls = attempts + unknownAttempts;
  const written = await dbRetry(rt, () =>
    ops.updateOne(
      { digest: digestHex, txid, status: 'broadcast' },
      {
        $set: {
          status: 'failed',
          outcomeUnknown: true,
          error: `outcome unknown: no receipt could be read after ${polls} polls`,
        },
      },
    ),
  );
  if (written.matchedCount === 0) return;
  log.error(
    `[tronSponsor] ${rt.chain} ${txid}: outcome unknown after ${polls} polls (node unreachable?); counted as a failure of ${atStake} energy until it can be read`,
  );
  if (!failureNoted && !headOk) {
    await recordOnchainFailure(rt, txid, digestHex, atStake);
  }
}

/**
 * Settle what pollers left behind (run at startup and every few minutes):
 *  - a record still 'broadcast' with no poller in this process (a restart, a
 *    poller that died on a database error) gets a poller again;
 *  - a record whose outcome was unknown is read once more and corrected
 *    (confirmed, failed with its real energy, or never included).
 */
export async function reconcileSponsoredOps(rt: TronRuntime): Promise<void> {
  const { ops, reservations } = await rt.collections();
  const pending = await ops
    .find({ chain: rt.chain, status: 'broadcast' })
    .limit(200)
    .toArray();
  for (const p of pending) {
    const ageMs = rt.nowMs() - new Date(p.createdAt).getTime();
    confirmSponsoredTx(
      rt,
      String(p.txid),
      String(p.digest),
      ageMs > 10 * 60_000 ? 1 : rt.confirm.attempts,
    ).catch((e) => log.error(e));
  }
  const unknown = await ops
    .find({
      chain: rt.chain,
      status: 'failed',
      outcomeUnknown: true,
      createdAt: { $gte: new Date(rt.nowMs() - 7 * 86_400_000) },
    })
    .limit(200)
    .toArray();
  for (const u of unknown) {
    const txid = String(u.txid);
    const digestHex = String(u.digest);
    try {
      const solidHeadMs = (await rt.client.getNowBlock({ solidified: true }))
        .timestamp;
      const info = await rt.client.getTransactionInfo(txid, {
        solidified: true,
      });
      const filter = { status: 'failed', outcomeUnknown: true };
      if (info !== null) {
        await writeReceipt(rt, txid, digestHex, info, filter, false);
      } else if (
        typeof u.txExpiration === 'number' &&
        solidHeadMs > BigInt(u.txExpiration) &&
        (await rt.client.getTransactionInfo(txid)) === null
      ) {
        await ops.updateOne(
          { digest: digestHex, txid, ...filter },
          {
            $set: { error: 'expired or dropped (never included in a block)' },
            $unset: { outcomeUnknown: '' },
          },
        );
        await reservations.deleteOne({
          chain: rt.chain,
          vault: FAILURE_EVENT_VAULT,
          nonce: txid,
        });
      }
    } catch (e) {
      log.warn(
        `[tronSponsor] ${rt.chain}: could not reconcile ${txid} yet: ${(e as Error).message}`,
      );
    }
  }
}

/**
 * Accept and broadcast. Every error this throws carries
 * `refusal: 'defer' | 'requote' | 'fail'` (TRON_FIX_SPEC §4): refusals say
 * which; anything else (the node, the database, an unknown broadcast
 * outcome) is transient, so it is `defer`.
 */
export async function broadcast(
  req: TronBroadcastRequest,
  opts: BroadcastOptions = {},
): Promise<{ txid: string }> {
  try {
    if (!req || typeof req !== 'object' || !isTronChain(req.chain)) {
      refuse('Invalid or unsupported TRON chain');
    }
    const { txid, confirmation } = await acceptAndBroadcast(
      getRuntime(req.chain),
      req,
      opts,
    );
    confirmation?.catch((e) => log.error(e));
    return { txid };
  } catch (e) {
    if (e instanceof Error && !(e instanceof TronSponsorRefusal)) {
      try {
        (e as Error & { refusal?: TronRefusalKind }).refusal = refusalKindOf(e);
      } catch {
        // a frozen error object: the caller falls back to `defer`
      }
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

/** Throws on a config the relay must not run with (override conflicts). */
export function assertTronConfig(
  env: NodeJS.ProcessEnv = process.env,
  cfg: TronConfigSource = config,
): void {
  for (const chain of TRON_CHAINS) {
    resolveTronNetwork(chain);
  }
  configuredEnergyPriceSun(env);
  configuredMarkup();
  configuredNewVaultMaxEnergy(env, cfg);
  configuredNewVaultPaidOps(env, cfg);
  configuredMaxNewVaultFailedEnergyPerHour(env, cfg);
}

/** Re-attach pollers to broadcasts a restart left unsettled. */
export async function resumePendingConfirmations(): Promise<void> {
  for (const chain of TRON_CHAINS) {
    let rt: TronRuntime;
    try {
      rt = getRuntime(chain);
    } catch {
      continue;
    }
    await reconcileSponsoredOps(rt).catch((e) => log.error(e));
  }
}

const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
let reconcileTimer: ReturnType<typeof setInterval> | null = null;

/** Start the periodic reconciler (idempotent; never keeps the process up). */
export function startTronReconciler(): void {
  if (reconcileTimer !== null) return;
  reconcileTimer = setInterval(() => {
    resumePendingConfirmations().catch((e) => log.error(e));
  }, RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();
}

export async function logTronSponsorStatus(): Promise<void> {
  log.info(
    `[tronSponsor] kill switch TRON_SPONSOR_ENABLED=${isKillSwitchOn() ? 'on' : 'OFF'}`,
  );
  for (const chain of TRON_CHAINS) {
    try {
      const rt = getRuntime(chain);
      const n = rt.network;
      const reason = unavailableReason(rt);
      log.info(
        `[tronSponsor] ${chain}: ${reason === null ? 'ENABLED' : `disabled (${reason})`}; factory=${n.factory ?? '-'} sponsor=${n.sponsor ?? '-'} feeCollector=${n.feeCollector ?? '-'} energyPrice=${rt.energyPriceSun} sun rental=${rt.rental?.name ?? 'off'}`,
      );
      if (rt.relayerError) {
        log.error(`[tronSponsor] ${chain}: relayer keys: ${rt.relayerError}`);
      } else if (rt.relayers.length === 0) {
        log.warn(
          `[tronSponsor] ${chain}: no relayers — set ${relayerEnvVar(chain)} (comma-separated hex keys)`,
        );
      } else if (rt.relayerSource === 'generated') {
        log.warn(
          `[tronSponsor] ${chain}: generated relayer ${rt.relayers[0].address} at ${relayerFilePath(chain)} — fund it and allow-list it with sponsor.setRelayer`,
        );
      }
      if (n.sponsor === null) continue;
      let origin: string | null = null;
      try {
        const meta = await sponsorMeta(rt);
        origin = meta.origin;
        const res = await rt.client.getAccountResource(meta.origin);
        log.info(
          `[tronSponsor] ${chain}: S=${meta.origin} energy ${res.availableEnergy}/${res.energyLimit} origin_energy_limit=${meta.originEnergyLimit} percent=${meta.consumeUserResourcePercent}`,
        );
        if (meta.consumeUserResourcePercent !== 0n) {
          log.error(
            `[tronSponsor] ${chain}: sponsor consume_user_resource_percent must be 0`,
          );
        }
      } catch (e) {
        log.warn(
          `[tronSponsor] ${chain}: sponsor read failed${origin ? ` (S=${origin})` : ''}: ${(e as Error).message}`,
        );
      }
      for (const r of rt.relayers) {
        try {
          const [acct, res, allowed] = await Promise.all([
            rt.client.getAccount(r.address),
            rt.client.getAccountResource(r.address),
            rt.client
              .triggerConstant({
                owner: r.address,
                contract: n.sponsor,
                data: encodeIsRelayer(r.address),
              })
              .then((c) => (c.ok ? decodeBoolResult(c.result) : false)),
          ]);
          log.info(
            `[tronSponsor] ${chain}: relayer ${r.address} (${rt.relayerSource}) TRX=${acct?.balance ?? 0n} sun bandwidth=${res.availableBandwidth} allow-listed=${allowed}`,
          );
          if (!allowed) {
            log.error(
              `[tronSponsor] ${chain}: relayer ${r.address} is NOT allow-listed on the sponsor; every broadcast from it will fail simulation`,
            );
          }
        } catch (e) {
          log.warn(
            `[tronSponsor] ${chain}: relayer ${r.address} status failed: ${(e as Error).message}`,
          );
        }
      }
    } catch (e) {
      log.error(`[tronSponsor] ${chain}: ${(e as Error).message}`);
    }
  }
  await resumePendingConfirmations().catch((e) => log.error(e));
  startTronReconciler();
}

export default {
  getSponsorContext,
  getSponsorContextFresh,
  quote,
  broadcast,
  assertTronConfig,
  logTronSponsorStatus,
};
