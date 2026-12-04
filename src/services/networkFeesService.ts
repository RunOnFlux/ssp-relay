import axios from 'axios';
import config from 'config';
import log from '../lib/log';
import serviceHelper from './serviceHelper';

let currentFees = [];

async function obtainBitcoinFees() {
  const url = 'https://bitcoinfees.net/api.json';
  const url2 = 'https://api.blockcypher.com/v1/btc/main';

  let eco1: number | null = null;
  let normal1: number | null = null;
  let fast1: number | null = null;
  let eco2: number | null = null;
  let normal2: number | null = null;
  let fast2: number | null = null;

  // Try first source
  try {
    const res = await axios.get(url);
    eco1 = Math.ceil(res.data.fee_by_block_target[30] / 1000);
    normal1 = Math.ceil(res.data.fee_by_block_target[5] / 1000);
    fast1 = Math.ceil(res.data.fee_by_block_target[1] / 1000);
  } catch (error) {
    log.warn(`[FEES] bitcoinfees.net failed: ${error.message}`);
  }

  // Try second source
  try {
    const res2 = await axios.get(url2);
    eco2 = Math.ceil(res2.data.low_fee_per_kb / 1000);
    normal2 = Math.ceil(res2.data.medium_fee_per_kb / 1000);
    fast2 = Math.ceil(res2.data.high_fee_per_kb / 1000);
  } catch (error) {
    log.warn(`[FEES] blockcypher.com failed: ${error.message}`);
  }

  // If both sources failed, return false
  if (eco1 === null && eco2 === null) {
    log.error('[FEES] All BTC fee sources failed');
    return false;
  }

  // Use available values, prefer faster (higher) options when both available
  const economy =
    eco1 !== null && eco2 !== null ? Math.max(eco1, eco2) : (eco1 ?? eco2);
  const normal =
    normal1 !== null && normal2 !== null
      ? Math.max(normal1, normal2)
      : (normal1 ?? normal2);
  const fast =
    fast1 !== null && fast2 !== null
      ? Math.max(fast1, fast2)
      : (fast1 ?? fast2);

  const feesObject = {
    coin: 'btc',
    economy,
    normal,
    fast,
    recommended: fast,
  };
  return feesObject;
}

async function obtainLitecoinFees() {
  const url2 = 'https://api.blockcypher.com/v1/ltc/main';
  try {
    const res2 = await axios.get(url2);
    const eco2 = Math.ceil(res2.data.low_fee_per_kb / 1000);
    const normal2 = Math.ceil(res2.data.medium_fee_per_kb / 1000);
    const fast2 = Math.ceil(res2.data.high_fee_per_kb / 1000);

    // logic
    // prefer faster eco, faster fast, lower normal
    const economy = eco2;
    const normal = normal2;
    const fast = fast2;

    const feesObject = {
      coin: 'ltc',
      economy,
      normal,
      fast,
      recommended: fast,
    };
    return feesObject;
  } catch (error) {
    log.error(error);
    return false;
  }
}

async function obtainEthFees() {
  const url = `https://eth-mainnet.g.alchemy.com/v2/${config.keys.alchemy}`;
  try {
    const dataA = {
      id: Math.floor(Math.random() * 100000000),
      jsonrpc: '2.0',
      method: 'eth_gasPrice',
    };
    const dataB = {
      id: new Date().getTime(),
      jsonrpc: '2.0',
      method: 'rundler_maxPriorityFeePerGas',
    };
    const resA = await axios.post(url, dataA);
    const resB = await axios.post(url, dataB);
    let priorityFee = parseInt(resB.data.result, 16);
    if (priorityFee < 1250000000) {
      priorityFee = 1250000000;
    }
    const baseFee = +(
      Math.floor(parseInt(resA.data.result, 16) * 2) / 1e9
    ).toFixed(9);
    const economyFee = +(Math.floor(priorityFee * 1) / 1e9).toFixed(9);
    const normalFee = +(Math.floor(priorityFee * 1.1) / 1e9).toFixed(9);
    const fastFee = +(Math.floor(priorityFee * 1.2) / 1e9).toFixed(9);

    const feesObject = {
      coin: 'eth',
      base: baseFee,
      economy: economyFee,
      normal: normalFee,
      fast: fastFee,
      recommended: fastFee,
    };
    return feesObject;
  } catch (error) {
    log.error(error);
    return false;
  }
}

async function obtainSepoliaFees() {
  const url = `https://eth-sepolia.g.alchemy.com/v2/${config.keys.alchemy}`;
  try {
    const dataA = {
      id: Math.floor(Math.random() * 100000000),
      jsonrpc: '2.0',
      method: 'eth_gasPrice',
    };
    const dataB = {
      id: new Date().getTime(),
      jsonrpc: '2.0',
      method: 'rundler_maxPriorityFeePerGas',
    };
    const resA = await axios.post(url, dataA);
    const resB = await axios.post(url, dataB);
    let priorityFee = parseInt(resB.data.result, 16);
    if (priorityFee < 1250000000) {
      priorityFee = 1250000000;
    }
    const baseFee = +(
      Math.floor(parseInt(resA.data.result, 16) * 2) / 1e9
    ).toFixed(9);
    const economyFee = +(Math.floor(priorityFee * 1) / 1e9).toFixed(9);
    const normalFee = +(Math.floor(priorityFee * 1.1) / 1e9).toFixed(9);
    const fastFee = +(Math.floor(priorityFee * 1.2) / 1e9).toFixed(9);

    const feesObject = {
      coin: 'sepolia',
      base: baseFee,
      economy: economyFee,
      normal: normalFee,
      fast: fastFee,
      recommended: fastFee,
    };
    return feesObject;
  } catch (error) {
    log.error(error);
    return false;
  }
}

async function obtainAmoyFees() {
  const url = `https://polygon-amoy.g.alchemy.com/v2/${config.keys.alchemy}`;
  try {
    const dataA = {
      id: Math.floor(Math.random() * 100000000),
      jsonrpc: '2.0',
      method: 'eth_gasPrice',
    };
    const dataB = {
      id: new Date().getTime(),
      jsonrpc: '2.0',
      method: 'rundler_maxPriorityFeePerGas',
    };
    const resA = await axios.post(url, dataA);
    const resB = await axios.post(url, dataB);
    let priorityFee = parseInt(resB.data.result, 16);
    if (priorityFee < 1250000000) {
      priorityFee = 1250000000;
    }
    const baseFee = +(
      Math.floor(parseInt(resA.data.result, 16) * 2) / 1e9
    ).toFixed(9);
    const economyFee = +(Math.floor(priorityFee * 1) / 1e9).toFixed(9);
    const normalFee = +(Math.floor(priorityFee * 1.1) / 1e9).toFixed(9);
    const fastFee = +(Math.floor(priorityFee * 1.2) / 1e9).toFixed(9);

    const feesObject = {
      coin: 'amoy',
      base: baseFee,
      economy: economyFee,
      normal: normalFee,
      fast: fastFee,
      recommended: fastFee,
    };
    return feesObject;
  } catch (error) {
    log.error(error);
    return false;
  }
}

async function obtainPolygonFees() {
  const url = `https://polygon-mainnet.g.alchemy.com/v2/${config.keys.alchemy}`;
  try {
    const dataA = {
      id: Math.floor(Math.random() * 100000000),
      jsonrpc: '2.0',
      method: 'eth_gasPrice',
    };
    const dataB = {
      id: new Date().getTime(),
      jsonrpc: '2.0',
      method: 'rundler_maxPriorityFeePerGas',
    };
    const resA = await axios.post(url, dataA);
    const resB = await axios.post(url, dataB);
    let priorityFee = parseInt(resB.data.result, 16);
    if (priorityFee < 1250000000) {
      priorityFee = 1250000000;
    }
    const baseFee = +(
      Math.floor(parseInt(resA.data.result, 16) * 2) / 1e9
    ).toFixed(9);
    const economyFee = +(Math.floor(priorityFee * 1) / 1e9).toFixed(9);
    const normalFee = +(Math.floor(priorityFee * 1.1) / 1e9).toFixed(9);
    const fastFee = +(Math.floor(priorityFee * 1.2) / 1e9).toFixed(9);

    const feesObject = {
      coin: 'polygon',
      base: baseFee,
      economy: economyFee,
      normal: normalFee,
      fast: fastFee,
      recommended: fastFee,
    };
    return feesObject;
  } catch (error) {
    log.error(error);
    return false;
  }
}

async function obtainBaseFees() {
  const url = `https://base-mainnet.g.alchemy.com/v2/${config.keys.alchemy}`;
  try {
    const dataA = {
      id: Math.floor(Math.random() * 100000000),
      jsonrpc: '2.0',
      method: 'eth_gasPrice',
    };
    const dataB = {
      id: new Date().getTime(),
      jsonrpc: '2.0',
      method: 'rundler_maxPriorityFeePerGas',
    };
    const resA = await axios.post(url, dataA);
    const resB = await axios.post(url, dataB);
    const priorityFee = parseInt(resB.data.result, 16);
    const baseFee = +(
      Math.floor(parseInt(resA.data.result, 16) * 2) / 1e9
    ).toFixed(9);
    const economyFee = +(Math.floor(priorityFee * 2) / 1e9).toFixed(9);
    const normalFee = +(Math.floor(priorityFee * 2.2) / 1e9).toFixed(9);
    const fastFee = +(Math.floor(priorityFee * 2.4) / 1e9).toFixed(9);

    const feesObject = {
      coin: 'base',
      base: baseFee,
      economy: economyFee,
      normal: normalFee,
      fast: fastFee,
      recommended: fastFee,
    };
    return feesObject;
  } catch (error) {
    log.error(error);
    return false;
  }
}

async function obtainBscFees() {
  const url = `https://bnb-mainnet.g.alchemy.com/v2/${config.keys.alchemy}`;
  try {
    // const dataA = {
    //   id: Math.floor(Math.random() * 100000000),
    //   jsonrpc: '2.0',
    //   method: 'eth_gasPrice',
    // };
    const dataB = {
      id: new Date().getTime(),
      jsonrpc: '2.0',
      method: 'rundler_maxPriorityFeePerGas',
    };
    // const resA = await axios.post(url, dataA);
    const resB = await axios.post(url, dataB);
    const priorityFee = parseInt(resB.data.result, 16);
    // const baseFee = +(
    //   Math.floor(parseInt(resA.data.result, 16) * 2) / 1e9
    // ).toFixed(9);
    const economyFee = +(Math.floor(priorityFee * 1) / 1e9).toFixed(9);
    const normalFee = +(Math.floor(priorityFee * 1.1) / 1e9).toFixed(9);
    const fastFee = +(Math.floor(priorityFee * 1.2) / 1e9).toFixed(9);

    const feesObject = {
      coin: 'bsc',
      base: 0, // always 0!
      economy: economyFee,
      normal: normalFee,
      fast: fastFee,
      recommended: fastFee,
    };
    return feesObject;
  } catch (error) {
    log.error(error);
    return false;
  }
}

async function obtainAvaxFees() {
  const url = `https://avax-mainnet.g.alchemy.com/v2/${config.keys.alchemy}`;
  try {
    const dataA = {
      id: Math.floor(Math.random() * 100000000),
      jsonrpc: '2.0',
      method: 'eth_gasPrice',
    };
    const dataB = {
      id: new Date().getTime(),
      jsonrpc: '2.0',
      method: 'rundler_maxPriorityFeePerGas',
    };
    const resA = await axios.post(url, dataA);
    const resB = await axios.post(url, dataB);
    const priorityFee = parseInt(resB.data.result, 16);
    const baseFee = +(
      Math.floor(parseInt(resA.data.result, 16) * 2) / 1e9
    ).toFixed(9);
    const economyFee = +(Math.floor(priorityFee * 1) / 1e9).toFixed(9);
    const normalFee = +(Math.floor(priorityFee * 1.1) / 1e9).toFixed(9);
    const fastFee = +(Math.floor(priorityFee * 1.2) / 1e9).toFixed(9);

    const feesObject = {
      coin: 'avax',
      base: baseFee,
      economy: economyFee,
      normal: normalFee,
      fast: fastFee,
      recommended: fastFee,
    };
    return feesObject;
  } catch (error) {
    log.error(error);
    return false;
  }
}

async function obtainXdcFees() {
  const url = `https://node-xdc.sspwallet.io`;
  try {
    const dataA = {
      id: Math.floor(Math.random() * 100000000),
      jsonrpc: '2.0',
      method: 'eth_gasPrice',
    };
    const dataB = {
      id: new Date().getTime(),
      jsonrpc: '2.0',
      method: 'eth_maxPriorityFeePerGas',
    };
    const resA = await axios.post(url, dataA);
    const resB = await axios.post(url, dataB);
    const priorityFee = parseInt(resB.data.result, 16);
    const baseFee = +(
      Math.floor(parseInt(resA.data.result, 16) * 2) / 1e9
    ).toFixed(9);
    const economyFee = +(Math.floor(priorityFee * 1) / 1e9).toFixed(9);
    const normalFee = +(Math.floor(priorityFee * 1.1) / 1e9).toFixed(9);
    const fastFee = +(Math.floor(priorityFee * 1.2) / 1e9).toFixed(9);

    const feesObject = {
      coin: 'xdc',
      base: baseFee,
      economy: economyFee,
      normal: normalFee,
      fast: fastFee,
      recommended: fastFee,
    };
    return feesObject;
  } catch (error) {
    log.error(error);
    return false;
  }
}

let i = -1;
const TESTNET_FEE_EVERY = 5;

async function fetchFees() {
  i += 1;
  const fees = [];
  let btcFee;
  let ltcFee;
  if (i % 10 === 1) {
    // intentional second round, prefer faster load for evm
    btcFee = await obtainBitcoinFees();
    await serviceHelper.delay(61000);
    ltcFee = await obtainLitecoinFees();
  } else {
    btcFee = currentFees.find((f) => f.coin === 'btc');
    ltcFee = currentFees.find((f) => f.coin === 'ltc');
  }
  const ethFee = await obtainEthFees();
  // Testnets: every TESTNET_FEE_EVERY cycles (~2 min) instead of every ~20 s.
  // Each refresh is two metered Alchemy calls per chain, and testnet fees
  // need no mainnet freshness. The first cycle (i = 0) fills them.
  let sepFee;
  let amoyFee;
  if (i % TESTNET_FEE_EVERY === 0) {
    sepFee = await obtainSepoliaFees();
    amoyFee = await obtainAmoyFees();
  } else {
    sepFee = currentFees.find((f) => f.coin === 'sepolia');
    amoyFee = currentFees.find((f) => f.coin === 'amoy');
  }
  const polygonFee = await obtainPolygonFees();
  const baseFee = await obtainBaseFees();
  const bscFee = await obtainBscFees();
  const avaxFee = await obtainAvaxFees();
  const xdcFee = await obtainXdcFees();
  if (btcFee) {
    fees.push(btcFee);
  }
  if (ltcFee) {
    fees.push(ltcFee);
  }
  if (ethFee) {
    fees.push(ethFee);
  }
  if (sepFee) {
    fees.push(sepFee);
  }
  if (amoyFee) {
    fees.push(amoyFee);
  }
  if (polygonFee) {
    fees.push(polygonFee);
  }
  if (baseFee) {
    fees.push(baseFee);
  }
  if (bscFee) {
    fees.push(bscFee);
  }
  if (avaxFee) {
    fees.push(avaxFee);
  }
  if (xdcFee) {
    fees.push(xdcFee);
  }
  // Static UTXO fees (from ssp-wallet blockchains.ts)
  fees.push({
    coin: 'doge',
    economy: 1000,
    normal: 1100,
    fast: 1100,
    recommended: 1100,
  });
  fees.push({
    coin: 'zec',
    economy: 1,
    normal: 30,
    fast: 30,
    recommended: 30,
  });
  fees.push({
    coin: 'bch',
    economy: 1,
    normal: 4,
    fast: 4,
    recommended: 4,
  });
  fees.push({
    coin: 'rvn',
    economy: 1000,
    normal: 1025,
    fast: 1050,
    recommended: 1050,
  });
  fees.push({
    coin: 'flux',
    economy: 1,
    normal: 1,
    fast: 1,
    recommended: 1,
  });
  fees.push({
    coin: 'fluxTestnet',
    economy: 1,
    normal: 1,
    fast: 1,
    recommended: 1,
  });
  // BTC testnets — from ssp-wallet blockchains
  fees.push({
    coin: 'btcTestnet',
    economy: 1, // minFeePerByte=1
    normal: 5, // feePerByte=5
    fast: 5,
    recommended: 5,
  });
  fees.push({
    coin: 'btcSignet',
    economy: 1, // minFeePerByte=1
    normal: 4, // feePerByte=4
    fast: 4,
    recommended: 4,
  });
  currentFees = fees;
  await serviceHelper.delay(18000); // every 18 seconds
  fetchFees();
}

/**
 * The cached per-unit fee rate for a chain id (the `coin` served on
 * /v1/networkfees, e.g. 'btc', 'ltc', 'doge'): `recommended`, else `fast`.
 * null when the chain is unknown or no positive finite rate is cached yet.
 * Synchronous and network-free (reads the last fetchFees result).
 */
export function getNetworkFeeRate(chain: string): number | null {
  if (typeof chain !== 'string' || !chain) return null;
  const entry = currentFees.find(
    (f: { coin?: unknown }) => f && f.coin === chain,
  ) as { recommended?: unknown; fast?: unknown } | undefined;
  if (!entry) return null;
  for (const v of [entry.recommended, entry.fast]) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

/** Test helper: replace the cached fee list. */
export function setCachedFeesForTests(fees: unknown[]): void {
  currentFees = fees;
}

async function networkFees(res) {
  const timeout = 10000; // 10 second timeout
  const startTime = Date.now();

  while (currentFees.length === 0) {
    if (Date.now() - startTime > timeout) {
      return res.status(503).json({
        status: 'error',
        data: 'Network fees not yet available. Please try again in a moment.',
      });
    }
    await serviceHelper.delay(500);
  }

  res.json(currentFees);
}

export default {
  networkFees,
  fetchFees,
  getNetworkFeeRate,
  obtainBitcoinFees,
  obtainLitecoinFees,
  obtainEthFees,
  obtainSepoliaFees,
  obtainAmoyFees,
  obtainPolygonFees,
  obtainBaseFees,
  obtainBscFees,
  obtainAvaxFees,
  obtainXdcFees,
};
