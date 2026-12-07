// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck test suite
//
// 2026-11 re-review of the TRON sponsor. One block per finding; every test
// here fails on the code as it was before the fix.
import { expect } from 'chai';
import sinon from 'sinon';
import httpMocks from 'node-mocks-http';
import {
  approveCall,
  buildConfig,
  buildOp,
  bytesToHex,
  decodeTransaction,
  deriveVault,
  localSigner,
  opDigest,
  opToJson,
  toHex20,
  trc20TransferCall,
  trxFee,
  trxTransferCall,
} from '@runonflux/tron-multisig';
import { TronHttpClient } from '@runonflux/tron-multisig/rpc';
import tronSponsorService, {
  CONTROL_CACHE_MS,
  MAX_RATE_AGE_MS,
  TronSponsorRefusal,
  __setRuntimeForTests,
  acceptAndBroadcast,
  assertSponsorableCalls,
  broadcast,
  clientKeyOf,
  confirmSponsoredTx,
  ensureTronIndexes,
  getSponsorContext,
  getSponsorContextFresh,
  quoteWithRuntime,
  ratesFromFeed,
  reconcileSponsoredOps,
  refusalKindOf,
  setTronIndexFailure,
} from '../../src/services/tronSponsorService';
import tronSponsorApi from '../../src/apiServices/tronSponsorApi';
import transactionDecoder from '../../src/services/transactionDecoder';
import ratesService from '../../src/services/ratesService';
import { logAuthModeBanner } from '../../src/middleware/authMiddleware';
import log from '../../src/lib/log';
import {
  COLLECTOR,
  IMPLEMENTATION,
  NETWORK,
  NOW_MS,
  RECIPIENT,
  S_ORIGIN,
  USDT,
  broadcastRequest,
  makeOp,
  makeRuntime,
  testVault,
  vectors,
} from '../helpers/tronRuntime';

const HOSTILE = 'TSvjcijsjWBkG4b1Gw2pGfyGHmL427rLzG';
const OTHER_VAULT = 'TFhcYVArFkJW6bPUDid4AFCAjKmh6Ez3vv';
const trxCall = [trxTransferCall(RECIPIENT, 1_000_000n)];
const neverConfirm = { sleep: () => new Promise(() => undefined) };

const key = (seed: number) => localSigner(new Uint8Array(32).fill(seed));

function vaultOf(members, m, signing = members) {
  const config = buildConfig(
    members.map((k) => k.address),
    m,
  );
  const vault = deriveVault(NETWORK, config).address;
  return {
    config,
    vault,
    sign(op) {
      const d = opDigest(NETWORK.chainId, vault, op);
      return signing.map((k) => `0x${bytesToHex(k.signDigest(d))}`);
    },
  };
}

function fund(env, v) {
  env.node.state.accounts.set(v.vault, { balance: 100_000_000n });
  env.node.state.accounts.set(RECIPIENT, { balance: 1n });
}

function emptyCall(to, value = 0n) {
  return { to, value, data: new Uint8Array(0), tokenId: 0n, tokenValue: 0n };
}

function cloneRuntime(impl: string) {
  return (
    '363d3d373d3d3d363d73' +
    toHex20(impl).replace(/^0x/, '') +
    '5af43d82803e903d91602b57fd5bf3' +
    'ab'.repeat(32)
  );
}

function receipt(txid, result = 'SUCCESS', energy = 100_000) {
  return {
    id: txid,
    blockNumber: 70_000_001,
    blockTimeStamp: 1_789_999_003_000,
    fee: 0,
    ...(result === 'SUCCESS' ? {} : { result: 'FAILED' }),
    receipt: {
      energy_usage_total: energy,
      origin_energy_usage: energy,
      net_usage: 1_200,
      result: result === 'SUCCESS' ? 'SUCCESS' : 'REVERT',
    },
  };
}

async function outcome(p) {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    return { ok: false, error: e };
  }
}

function failureEvents(cols) {
  return cols.reservations.docs.filter((d) => d.vault === '#failure');
}

/** A client over the fake node whose listed paths fail like a dead node. */
function withDeadPaths(env, dead: () => string[]) {
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (dead().includes(path)) throw new Error('connect ETIMEDOUT');
    return env.node.fetch(url, init);
  };
  env.rt.client = new TronHttpClient('https://node.test', fetch, {
    now: () => Number(env.node.state.block.timestamp) + 1000,
  });
}

function countRequests(node) {
  const by = {};
  for (const r of node.state.requests) by[r.path] = (by[r.path] ?? 0) + 1;
  return { total: node.state.requests.length, by };
}

describe('TRON sponsor — 2026-11 re-review', function () {
  afterEach(function () {
    sinon.restore();
    setTronIndexFailure(null);
    __setRuntimeForTests('tron', null);
  });

  // -------------------------------------------------------------------------
  describe('1. no sponsored call may run unknown code', function () {
    function hostile(env) {
      env.node.state.contracts.set(HOSTILE, { runtimecode: '6080604052' });
      env.node.state.accounts.set(HOSTILE, { balance: 0n, type: 'Contract' });
    }

    it('refuses a zero-value, empty-calldata call to a contract (it runs the fallback)', async function () {
      const env = makeRuntime();
      hostile(env);
      const v = testVault();
      const r = await outcome(
        assertSponsorableCalls(env.rt, v.vault, [emptyCall(HOSTILE)]),
      );
      expect(r.ok).to.equal(false);
      expect(r.error.name).to.equal('TronSponsorRefusal');
      expect(r.error.message).to.match(
        /call 0: an empty call to a contract can't be sponsored/,
      );
    });

    it('refuses the 16-call Op of empty calls to a contract before simulating or broadcasting', async function () {
      const env = makeRuntime();
      hostile(env);
      const v = testVault();
      fund(env, v);
      const op = makeOp({
        calls: Array.from({ length: 16 }, () => emptyCall(HOSTILE)),
        nonce: 1n,
        feeAmount: 20_000_000n,
      });
      const r = await outcome(
        acceptAndBroadcast(env.rt, broadcastRequest(v, op), {
          clientKey: clientKeyOf('203.0.113.5'),
        }),
      );
      expect(r.ok).to.equal(false);
      expect(r.error.message).to.match(/an empty call to a contract/);
      expect(env.node.state.broadcasts).to.have.length(0);
      expect(env.cols.ops.docs).to.have.length(0);
      expect(
        env.node.state.requests.filter(
          (q) => q.path === '/wallet/triggerconstantcontract',
        ),
      ).to.have.length(0);
    });

    it('refuses it when it hides among ordinary transfers, and when the node cannot say "no code"', async function () {
      const env = makeRuntime();
      hostile(env);
      const v = testVault();
      const mixed = await outcome(
        assertSponsorableCalls(env.rt, v.vault, [
          trxTransferCall(RECIPIENT, 1n),
          trc20TransferCall(USDT, RECIPIENT, 1n),
          emptyCall(HOSTILE),
        ]),
      );
      expect(mixed.error?.message).to.match(/call 2: an empty call/);
      // A lagging node answers {} for the contract, but its account is typed
      // Contract: "unknown", never "no code".
      env.node.state.contracts.delete(HOSTILE);
      const unknown = await outcome(
        assertSponsorableCalls(env.rt, v.vault, [emptyCall(HOSTILE)]),
      );
      expect(unknown.error?.message).to.match(/an empty call to a contract/);
    });

    it('still allows an empty call to a plain account, to an SSP vault clone and to the vault itself', async function () {
      const env = makeRuntime();
      const v = testVault();
      env.node.state.contracts.set(OTHER_VAULT, {
        runtimecode: cloneRuntime(IMPLEMENTATION),
      });
      await assertSponsorableCalls(env.rt, v.vault, [
        emptyCall(RECIPIENT),
        emptyCall(OTHER_VAULT),
        emptyCall(v.vault),
      ]);
    });

    it('prices an empty zero-value call without the new-account allowance', async function () {
      const env = makeRuntime();
      const v = testVault();
      fund(env, v);
      const fresh = key(0x7a).address; // never activated
      const quoteOf = async (call) =>
        BigInt(
          (
            await quoteWithRuntime(
              env.rt,
              {
                chain: 'tron',
                signers: [...v.config.signers],
                threshold: 2,
                calls: opToJson(
                  buildOp({
                    calls: [call],
                    nonce: 0n,
                    deadline: 1n,
                    fee: trxFee(1n, COLLECTOR),
                  }),
                ).calls,
              },
              { trusted: false },
            )
          ).energy.estimate,
        );
      const zero = await quoteOf(emptyCall(fresh));
      const paying = await quoteOf(trxTransferCall(fresh, 1n));
      expect(paying - zero).to.equal(25_000n);
    });
  });

  // -------------------------------------------------------------------------
  describe('2. failure budgets count what is in flight', function () {
    function failing(env, energy = 380_000) {
      env.node.state.broadcastReply = (hex) => {
        const id = decodeTransaction(hex).txid;
        env.node.state.txInfo.set(id, receipt(id, 'FAILED', energy));
        return { result: true, txid: id };
      };
    }

    it('a burst of 10 fresh vaults from one client: at most 3 are broadcast', async function () {
      const env = makeRuntime();
      failing(env);
      const K = clientKeyOf('198.51.100.9');
      const reqs = [];
      for (let i = 0; i < 10; i++) {
        const v = vaultOf([key(0x50 + 2 * i), key(0x51 + 2 * i)], 2);
        fund(env, v);
        reqs.push(broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })));
      }
      const results = await Promise.all(
        reqs.map((r) =>
          outcome(acceptAndBroadcast(env.rt, r, { clientKey: K })),
        ),
      );
      const accepted = results.filter((r) => r.ok);
      expect(accepted.length).to.be.at.most(3);
      expect(accepted.length).to.be.at.least(1);
      expect(env.node.state.broadcasts).to.have.length(accepted.length);
      for (const r of results.filter((x) => !x.ok)) {
        expect(r.error.message).to.match(/waiting for confirmation/);
        expect(r.error.refusal).to.equal('defer');
      }
      // A refused Op leaves no record behind (it never held a slot).
      expect(env.cols.ops.docs).to.have.length(accepted.length);
      await Promise.all(accepted.map((r) => r.value.confirmation));
      expect(failureEvents(env.cols)).to.have.length(accepted.length);
    });

    it('the new-vault pool counts unconfirmed Ops of other clients too', async function () {
      // 100k simulated → 125k at stake each; a 300k pool admits two at once.
      const env = makeRuntime({
        maxNewVaultFailedEnergyPerHour: 300_000,
        ...neverConfirm,
      });
      const results = [];
      for (let i = 0; i < 4; i++) {
        const v = vaultOf([key(0x90 + 2 * i), key(0x91 + 2 * i)], 2);
        fund(env, v);
        results.push(
          await outcome(
            acceptAndBroadcast(
              env.rt,
              broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
              { clientKey: clientKeyOf(`198.51.100.${20 + i}`) },
            ),
          ),
        );
      }
      expect(results.map((r) => r.ok)).to.deep.equal([
        true,
        true,
        false,
        false,
      ]);
      expect(env.cols.ops.docs.map((d) => d.energyAtStake)).to.deep.equal([
        125_000, 125_000,
      ]);
    });

    it('an Op seen succeeding in a block stops counting', async function () {
      const env = makeRuntime({ maxNewVaultFailedEnergyPerHour: 200_000 });
      // In a block (head) with SUCCESS, not solidified yet.
      env.node.state.broadcastReply = (hex) => {
        const id = decodeTransaction(hex).txid;
        env.node.state.blockTxInfo.set(id, receipt(id));
        return { result: true, txid: id };
      };
      const a = vaultOf([key(0xa1), key(0xa2)], 2);
      const b = vaultOf([key(0xa3), key(0xa4)], 2);
      fund(env, a);
      fund(env, b);
      const first = await acceptAndBroadcast(
        env.rt,
        broadcastRequest(a, makeOp({ calls: trxCall, nonce: 1n })),
      );
      // Do not wait for the (never solidifying) poller to finish: one poll is
      // enough for it to see the head receipt.
      await new Promise((resolve) => setImmediate(resolve));
      for (let i = 0; i < 20 && !env.cols.ops.docs[0].inBlockOk; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(env.cols.ops.docs[0].inBlockOk).to.equal(true);
      const second = await acceptAndBroadcast(
        env.rt,
        broadcastRequest(b, makeOp({ calls: trxCall, nonce: 1n })),
      );
      expect(second.txid).to.match(/^[0-9a-f]{64}$/);
      await first.confirmation;
    });

    it('the rental cap is persisted: a restarted relay cannot rent past it', async function () {
      const rented = [];
      const rental = {
        name: 'mock',
        rent: async (p) => {
          rented.push(p);
          return { orderId: `o${rented.length}` };
        },
      };
      const env1 = makeRuntime({
        rental,
        rentalMaxPerHour: 1,
        ...neverConfirm,
      });
      // S is short before and after the "rental" (the mock delivers nothing).
      env1.node.state.resources.set(S_ORIGIN, {
        EnergyLimit: 50_000,
        EnergyUsed: 0,
      });
      const a = vaultOf([key(0xb1), key(0xb2)], 2);
      fund(env1, a);
      await outcome(
        acceptAndBroadcast(
          env1.rt,
          broadcastRequest(a, makeOp({ calls: trxCall, nonce: 1n })),
        ),
      );
      expect(rented).to.have.length(1);
      // "Restart": a fresh runtime (fresh in-memory provider cap), same
      // database, another Op.
      const env2 = makeRuntime({
        rental,
        rentalMaxPerHour: 1,
        collections: env1.rt.collections,
        ...neverConfirm,
      });
      env2.node.state.resources.set(S_ORIGIN, {
        EnergyLimit: 50_000,
        EnergyUsed: 0,
      });
      const b = vaultOf([key(0xb3), key(0xb4)], 2);
      fund(env2, b);
      const r = await outcome(
        acceptAndBroadcast(
          env2.rt,
          broadcastRequest(b, makeOp({ calls: trxCall, nonce: 1n })),
        ),
      );
      expect(r.ok).to.equal(false);
      expect(r.error.message).to.match(/sponsor energy is low/);
      expect(rented).to.have.length(1);
    });
  });

  // -------------------------------------------------------------------------
  describe('3. the public quote route cannot starve the node budget', function () {
    function quoteRequest(v, recipients) {
      return {
        chain: 'tron',
        signers: [...v.config.signers],
        threshold: 2,
        calls: opToJson(
          buildOp({
            calls: recipients.map((r) => trxTransferCall(r, 1n)),
            nonce: 0n,
            deadline: 1n,
            fee: trxFee(1n, COLLECTOR),
          }),
        ).calls,
      };
    }
    const recipients = (base, n = 16) =>
      Array.from({ length: n }, (_, i) => key(base + i).address);

    it('a 16-call quote costs at most 40 node requests; a repeat a handful', async function () {
      const env = makeRuntime();
      const v = testVault();
      fund(env, v);
      env.node.state.requests.length = 0;
      await quoteWithRuntime(env.rt, quoteRequest(v, recipients(0x60)), {
        trusted: false,
      });
      const first = countRequests(env.node);
      expect(first.total).to.be.at.most(40);
      expect(first.by['/wallet/getnowblock']).to.equal(1);
      env.node.state.requests.length = 0;
      await quoteWithRuntime(env.rt, quoteRequest(v, recipients(0x60)), {
        trusted: false,
      });
      expect(countRequests(env.node).total).to.be.at.most(5);
    });

    it('refuses public quotes once their per-minute node budget is spent — and nothing else', async function () {
      const env = makeRuntime({ quoteNodeReadsPerMinute: 45 });
      const v = testVault();
      fund(env, v);
      await quoteWithRuntime(env.rt, quoteRequest(v, recipients(0x60)), {
        trusted: false,
      });
      const before = env.node.state.requests.length;
      const r = await outcome(
        quoteWithRuntime(env.rt, quoteRequest(v, recipients(0x80)), {
          trusted: false,
        }),
      );
      expect(r.ok).to.equal(false);
      expect(r.error.name).to.equal('TronSponsorRefusal');
      expect(r.error.refusal).to.equal('defer');
      expect(r.error.message).to.match(/quotes are temporarily busy/);
      // The budget is a hard bound on what the quote route sends the node.
      expect(env.node.state.requests.length).to.be.at.most(45);
      expect(env.node.state.requests.length - before).to.be.at.most(10);
      // The refused quote did not keep a nonce reservation.
      expect(
        env.cols.reservations.docs.filter(
          (d) => d.vault === v.vault && d.source === 'relay',
        ),
      ).to.have.length(1);
      // The enterprise hook and broadcasts are not charged to it.
      const trusted = await quoteWithRuntime(
        env.rt,
        quoteRequest(v, recipients(0xa0, 2)),
        { trusted: true },
      );
      expect(trusted.vault).to.equal(v.vault);
      const sent = await acceptAndBroadcast(
        { ...env.rt, ...neverConfirm },
        broadcastRequest(v, makeOp({ calls: trxCall, nonce: 9n })),
      );
      expect(sent.txid).to.match(/^[0-9a-f]{64}$/);
      // The next minute has a fresh budget.
      env.clock.now += 61_000;
      const later = await quoteWithRuntime(
        env.rt,
        quoteRequest(v, recipients(0x80, 2)),
        { trusted: false },
      );
      expect(later.vault).to.equal(v.vault);
    });

    it('a broadcast never trusts a "no code" answer cached by a quote', async function () {
      const env = makeRuntime({ ...neverConfirm });
      const v = testVault();
      fund(env, v);
      const target = key(0x77).address;
      env.node.state.accounts.set(target, { balance: 1n });
      // The quote sees a plain account ...
      await quoteWithRuntime(env.rt, quoteRequest(v, [target]), {
        trusted: false,
      });
      // ... then code appears there (CREATE2) within the same second.
      env.node.state.contracts.set(target, { runtimecode: '6080604052' });
      env.node.state.accounts.set(target, { balance: 1n, type: 'Contract' });
      const r = await outcome(
        acceptAndBroadcast(
          env.rt,
          broadcastRequest(
            v,
            makeOp({ calls: [trxTransferCall(target, 1n)], nonce: 0n }),
          ),
        ),
      );
      expect(r.ok).to.equal(false);
      expect(r.error.message).to.match(/TRX transfer to a contract/);
    });
  });

  // -------------------------------------------------------------------------
  describe('4. the confirmation poller never fails open', function () {
    const RECEIPT_PATHS = [
      '/wallet/gettransactioninfobyid',
      '/walletsolidity/gettransactioninfobyid',
      '/walletsolidity/getnowblock',
    ];

    it('an unreadable outcome is recorded as UNKNOWN and counted as a failure at the energy at stake', async function () {
      const env = makeRuntime();
      let dead = [];
      withDeadPaths(env, () => dead);
      const v = testVault();
      fund(env, v);
      const K = clientKeyOf('198.51.100.77');
      // The transaction really failed on-chain; the relay just cannot read it.
      env.node.state.broadcastReply = (hex) => {
        const id = decodeTransaction(hex).txid;
        env.node.state.txInfo.set(id, receipt(id, 'FAILED', 90_000));
        dead = RECEIPT_PATHS;
        return { result: true, txid: id };
      };
      const { txid, confirmation } = await acceptAndBroadcast(
        env.rt,
        broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
        { clientKey: K },
      );
      await confirmation;
      const rec = env.cols.ops.docs[0];
      expect(rec.status).to.equal('failed');
      expect(rec.outcomeUnknown).to.equal(true);
      expect(rec.error).to.match(/outcome unknown/);
      // Before the fix: `failed`, energy null, and NOTHING counted.
      const events = failureEvents(env.cols);
      expect(events).to.have.length(1);
      expect(events[0]).to.include({
        nonce: txid,
        energy: 125_000, // 1.25 × the 100k simulated: what was at stake
        opVault: v.vault,
        clientKey: K,
      });
      expect(events[0].signers).to.have.length(2);

      // ... and it counts against the vault: two of them pause it.
      env.node.state.broadcastReply = (hex) => {
        const id = decodeTransaction(hex).txid;
        dead = RECEIPT_PATHS;
        return { result: true, txid: id };
      };
      dead = [];
      env.clock.now += 3_000;
      env.node.state.block.timestamp += 3_000n;
      const other = vaultOf([key(0xc5), key(0xc6)], 2);
      void other;
      const again = await outcome(
        acceptAndBroadcast(
          env.rt,
          broadcastRequest(v, makeOp({ calls: trxCall, nonce: 2n })),
        ),
      );
      // The signing keys already have one counted failure; the second Op is
      // admitted, fails to be read too, and then the vault is paused.
      expect(again.ok).to.equal(true);
      await again.value.confirmation;
      dead = [];
      env.clock.now += 3_000;
      env.node.state.block.timestamp += 3_000n;
      const third = await outcome(
        acceptAndBroadcast(
          env.rt,
          broadcastRequest(v, makeOp({ calls: trxCall, nonce: 3n })),
        ),
      );
      expect(third.ok).to.equal(false);
      expect(third.error.message).to.match(/failed on-chain 2 times/);
    });

    it('the reconciler corrects an unknown outcome once the receipt can be read', async function () {
      const env = makeRuntime();
      let dead = [];
      withDeadPaths(env, () => dead);
      const v = testVault();
      fund(env, v);
      let id = '';
      env.node.state.broadcastReply = (hex) => {
        id = decodeTransaction(hex).txid;
        dead = RECEIPT_PATHS;
        return { result: true, txid: id };
      };
      const { confirmation } = await acceptAndBroadcast(
        env.rt,
        broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
      );
      await confirmation;
      expect(env.cols.ops.docs[0].outcomeUnknown).to.equal(true);
      expect(failureEvents(env.cols)).to.have.length(1);
      // The node is back and the transaction had in fact succeeded.
      dead = [];
      env.node.state.txInfo.set(id, receipt(id, 'SUCCESS', 98_000));
      await reconcileSponsoredOps(env.rt);
      const rec = env.cols.ops.docs[0];
      expect(rec.status).to.equal('confirmed');
      expect(rec.outcomeUnknown).to.equal(undefined);
      expect(rec.energyUsed).to.equal(98_000);
      // The conservative failure is withdrawn.
      expect(failureEvents(env.cols)).to.have.length(0);
    });

    it('keeps polling through node errors and records the real receipt when the node comes back', async function () {
      // 3 normal polls all fail; the receipt becomes readable during the
      // extended (unknown-outcome) polls. Before: `failed` after 3 polls.
      const env = makeRuntime();
      let dead = [];
      let polls = 0;
      withDeadPaths(env, () => dead);
      env.rt.sleep = async () => {
        polls += 1;
        if (polls > 6) dead = [];
      };
      const v = testVault();
      fund(env, v);
      env.node.state.broadcastReply = (hex) => {
        const id = decodeTransaction(hex).txid;
        env.node.state.txInfo.set(id, receipt(id, 'SUCCESS', 97_000));
        dead = RECEIPT_PATHS;
        return { result: true, txid: id };
      };
      const { confirmation } = await acceptAndBroadcast(
        env.rt,
        broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
      );
      await confirmation;
      expect(polls).to.be.greaterThan(3);
      expect(env.cols.ops.docs[0]).to.include({
        status: 'confirmed',
        energyUsed: 97_000,
      });
      expect(failureEvents(env.cols)).to.have.length(0);
    });

    it('a database error never leaves a record stuck in "broadcast": the reconciler settles it', async function () {
      const env = makeRuntime();
      const v = testVault();
      fund(env, v);
      let id = '';
      env.node.state.broadcastReply = (hex) => {
        id = decodeTransaction(hex).txid;
        env.node.state.txInfo.set(id, receipt(id, 'SUCCESS', 96_000));
        return { result: true, txid: id };
      };
      // The database fails for every write of the poller.
      const realUpdate = env.cols.ops.updateOne.bind(env.cols.ops);
      let dbDown = false;
      env.cols.ops.updateOne = async (...args) => {
        if (dbDown) throw new Error('MongoNetworkError: connection closed');
        return realUpdate(...args);
      };
      const { confirmation } = await acceptAndBroadcast(
        env.rt,
        broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
      );
      dbDown = true;
      const r = await outcome(confirmation);
      expect(r.ok).to.equal(false); // logged by the caller, not swallowed
      expect(env.cols.ops.docs[0].status).to.equal('broadcast');
      // The database is back; the periodic reconciler picks the record up.
      dbDown = false;
      await reconcileSponsoredOps(env.rt);
      for (
        let i = 0;
        i < 50 && env.cols.ops.docs[0].status === 'broadcast';
        i++
      ) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(env.cols.ops.docs[0]).to.include({
        status: 'confirmed',
        energyUsed: 96_000,
      });
    });

    it('one poller per transaction; a settled record is left alone', async function () {
      const env = makeRuntime();
      const v = testVault();
      fund(env, v);
      let id = '';
      env.node.state.broadcastReply = (hex) => {
        id = decodeTransaction(hex).txid;
        env.node.state.txInfo.set(id, receipt(id, 'SUCCESS', 95_000));
        return { result: true, txid: id };
      };
      const { confirmation } = await acceptAndBroadcast(
        env.rt,
        broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
      );
      await confirmation;
      const digest = env.cols.ops.docs[0].digest;
      env.node.state.txInfo.set(id, receipt(id, 'FAILED', 1));
      await confirmSponsoredTx(env.rt, id, digest);
      expect(env.cols.ops.docs[0].status).to.equal('confirmed');
    });
  });

  // -------------------------------------------------------------------------
  describe('5. the startup banner names exactly the routes that accept unsigned requests', function () {
    it('does not list /v1/tron/broadcast: it is strictly authenticated, never legacy-gated', function () {
      const saved = process.env.RELAY_LEGACY_UNAUTH_MODE;
      delete process.env.RELAY_LEGACY_UNAUTH_MODE;
      const warn = sinon.stub(log, 'warn');
      try {
        logAuthModeBanner();
      } finally {
        if (saved !== undefined) process.env.RELAY_LEGACY_UNAUTH_MODE = saved;
      }
      const banner = warn
        .getCalls()
        .map((c) => String(c.args[0]))
        .find((m) => m.includes('RELAY_LEGACY_UNAUTH_MODE=log'));
      expect(banner).to.be.a('string');
      expect(banner).to.include('/v1/sol/broadcast');
      expect(banner).to.not.include('/v1/tron/broadcast');
    });
  });

  // -------------------------------------------------------------------------
  describe('6. a stale TRX/USD rate never prices a USDT fee', function () {
    it('ratesFromFeed: fresh → the rate; stale or never fetched → no rate', function () {
      const crypto = { trx: 0.33, usdt: 1.001 };
      expect(
        ratesFromFeed(crypto, 1_000_000, 1_000_000 + 60_000),
      ).to.deep.equal({ trxUsd: 0.33, usdtUsd: 1.001 });
      expect(
        ratesFromFeed(crypto, 1_000_000, 1_000_000 + MAX_RATE_AGE_MS + 1),
      ).to.deep.equal({ trxUsd: null, usdtUsd: 1 });
      expect(ratesFromFeed(crypto, null, 1_000_000)).to.deep.equal({
        trxUsd: null,
        usdtUsd: 1,
      });
      expect(MAX_RATE_AGE_MS).to.equal(30 * 60 * 1000);
    });

    it('the rate feed reports when it last succeeded', function () {
      expect(ratesService.cryptoRatesFetchedAt).to.be.a('function');
      const at = ratesService.cryptoRatesFetchedAt();
      expect(at === null || typeof at === 'number').to.equal(true);
    });

    it('with a stale feed the quote offers TRX only and a USDT-fee broadcast is refused', async function () {
      const stale = () =>
        ratesFromFeed({ trx: 0.338, usdt: 1 }, NOW_MS - 2 * 3_600_000, NOW_MS);
      const env = makeRuntime({ rates: stale });
      const v = testVault();
      fund(env, v);
      env.node.state.trc20.set(USDT, new Map([[v.vault, 100_000_000n]]));
      const calls = opToJson(
        buildOp({
          calls: trxCall,
          nonce: 0n,
          deadline: 1n,
          fee: trxFee(1n, COLLECTOR),
        }),
      ).calls;
      const base = {
        chain: 'tron',
        signers: [...v.config.signers],
        threshold: 2,
        calls,
      };
      const q = await quoteWithRuntime(env.rt, base, { trusted: false });
      expect(q.feeOptions.map((o) => o.token)).to.deep.equal([
        'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
      ]);
      const asked = await outcome(
        quoteWithRuntime(
          env.rt,
          { ...base, feeToken: USDT },
          { trusted: false },
        ),
      );
      expect(asked.error?.message).to.match(/USDT fees are unavailable/);
      const sent = await outcome(
        acceptAndBroadcast(
          env.rt,
          broadcastRequest(
            v,
            makeOp({
              calls: trxCall,
              nonce: 5n,
              feeToken: 'USDT',
              feeAmount: 5_000_000n,
            }),
          ),
        ),
      );
      expect(sent.ok).to.equal(false);
      expect(sent.error.message).to.match(/cannot price a USDT fee/);
      expect(env.node.state.broadcasts).to.have.length(0);
    });
  });

  // -------------------------------------------------------------------------
  describe('7. the public route pays the relay price, not just its cost', function () {
    // 100,000 energy × 45 sun + 1,141 bytes × 1000 = 5,641,000 sun cost;
    // × 1.15 = 6,487,150 (the fake node bills the same bytes every time).
    it('refuses a fee that covers the cost but not the markup; the enterprise hook is not held to it', async function () {
      const env = makeRuntime({ ...neverConfirm });
      const v = testVault();
      fund(env, v);
      const op = makeOp({ calls: trxCall, nonce: 1n, feeAmount: 5_800_000n });
      const r = await outcome(
        acceptAndBroadcast(env.rt, broadcastRequest(v, op), {
          clientKey: clientKeyOf('198.51.100.3'),
        }),
      );
      expect(r.ok).to.equal(false);
      expect(r.error.message).to.match(/below the sponsored price/);
      expect(r.error.refusal).to.equal('requote');
      expect(env.node.state.broadcasts).to.have.length(0);
      const hook = await acceptAndBroadcast(env.rt, broadcastRequest(v, op), {
        trusted: true,
      });
      expect(hook.txid).to.match(/^[0-9a-f]{64}$/);
    });

    it('enforces the 2 TRX floor on a cheap Op', async function () {
      const env = makeRuntime({ ...neverConfirm });
      env.node.state.execute = { ok: true, energy: 10_000, result: '' };
      const v = testVault();
      fund(env, v);
      // cost ≈ 0.45 + 1.14 = 1.59 TRX; × 1.15 ≈ 1.83 TRX < the 2 TRX floor.
      const low = await outcome(
        acceptAndBroadcast(
          env.rt,
          broadcastRequest(
            v,
            makeOp({ calls: trxCall, nonce: 1n, feeAmount: 1_900_000n }),
          ),
        ),
      );
      expect(low.ok).to.equal(false);
      expect(low.error.message).to.match(/below the sponsored price 2000000/);
    });

    it('an Op that pays exactly what the relay quoted is accepted; one unit less is not', async function () {
      const env = makeRuntime({ ...neverConfirm });
      const v = testVault();
      fund(env, v);
      const q = await quoteWithRuntime(
        env.rt,
        {
          chain: 'tron',
          signers: [...v.config.signers],
          threshold: 2,
          calls: opToJson(
            buildOp({
              calls: trxCall,
              nonce: 0n,
              deadline: 1n,
              fee: trxFee(1n, COLLECTOR),
            }),
          ).calls,
        },
        { trusted: false },
      );
      env.node.state.execute = {
        ok: true,
        energy: Number(q.energy.estimate),
        result: '',
      };
      const opOf = (amount) =>
        makeOp({
          calls: trxCall,
          nonce: BigInt(q.nonce),
          deadline: BigInt(q.deadline),
          feeAmount: amount,
        });
      const quoted = BigInt(q.fee.amount);
      const under = await outcome(
        acceptAndBroadcast(env.rt, broadcastRequest(v, opOf(quoted - 1n))),
      );
      expect(under.ok).to.equal(false);
      expect(under.error.message).to.match(/below the sponsored price/);
      const exact = await acceptAndBroadcast(
        env.rt,
        broadcastRequest(v, opOf(quoted)),
      );
      expect(exact.txid).to.match(/^[0-9a-f]{64}$/);
    });
  });

  // -------------------------------------------------------------------------
  describe('8 + 12. sponsor indexes: fail closed, and the dashboard index', function () {
    function fakeDb(failOn?: string) {
      const created = [];
      return {
        created,
        collection(name) {
          return {
            async createIndex(keys, options) {
              if (failOn && JSON.stringify(keys) === failOn) {
                throw new Error('not authorized on sspdb to execute command');
              }
              created.push({ name, keys, options });
            },
          };
        },
      };
    }

    it('creates the unique lock indexes and {chain, createdAt} on tron_sponsor_ops', async function () {
      const db = fakeDb();
      sinon.stub(log, 'error');
      expect(await ensureTronIndexes(db)).to.equal(true);
      const ops = db.created.filter((c) => c.name === 'tron_sponsor_ops');
      expect(ops.map((c) => JSON.stringify(c.keys))).to.include(
        '{"chain":1,"createdAt":-1}',
      );
      expect(
        ops.find((c) => JSON.stringify(c.keys) === '{"digest":1}').options,
      ).to.deep.equal({ unique: true });
      expect(
        db.created.find(
          (c) => JSON.stringify(c.keys) === '{"chain":1,"vault":1,"nonce":1}',
        ).options,
      ).to.deep.equal({ unique: true });
    });

    it('a failed index creation turns sponsoring OFF instead of running without locks', async function () {
      const errors = sinon.stub(log, 'error');
      const env = makeRuntime();
      __setRuntimeForTests('tron', env.rt);
      expect(getSponsorContext('tron').enabled).to.equal(true);
      const ok = await ensureTronIndexes(
        fakeDb('{"chain":1,"vault":1,"nonce":1}'),
      );
      expect(ok).to.equal(false);
      expect(errors.called).to.equal(true);
      const ctx = getSponsorContext('tron');
      expect(ctx.enabled).to.equal(false);
      expect(ctx.disabledReason).to.equal('db_indexes');
      const v = testVault();
      fund(env, v);
      const r = await outcome(
        acceptAndBroadcast(
          env.rt,
          broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
        ),
      );
      expect(r.ok).to.equal(false);
      expect(r.error.message).to.match(/database indexes are missing/);
      expect(env.node.state.broadcasts).to.have.length(0);
      // Indexes in place again (a restart): sponsoring is back.
      expect(await ensureTronIndexes(fakeDb())).to.equal(true);
      expect(getSponsorContext('tron').enabled).to.equal(true);
    });
  });

  // -------------------------------------------------------------------------
  describe('9. the push notification never calls a contract interaction a transfer', function () {
    const LEAF = vectors.consumer.leaves['0-0'];
    const V = vectors.consumerOp;

    function payload(calls) {
      return JSON.stringify({
        format: 'ssp-tron-op',
        version: 1,
        network: 'mainnet',
        vault: LEAF.address,
        signers: LEAF.signers,
        threshold: 2,
        op: opToJson(
          buildOp({
            calls,
            nonce: 1n,
            deadline: 1790000000n,
            fee: trxFee(6_300_000n, V.op.fee.recipient),
          }),
        ),
        walletSignature: V.walletSignature,
      });
    }
    const generic = {
      receiver: 'decodingError',
      amount: 'decodingError',
      tokenSymbol: 'decodingError',
    };

    it('a transfer plus an approval is not summarised as the transfer', async function () {
      sinon.stub(log, 'error');
      const r = await transactionDecoder.decodeTransactionForApproval(
        payload([
          trc20TransferCall(USDT, RECIPIENT, 1_000_000n),
          approveCall(USDT, HOSTILE, 2n ** 255n),
        ]),
        'tron',
      );
      expect(r).to.deep.equal(generic);
    });

    it('nor is an empty zero-value call, or TRX sent along with calldata', async function () {
      sinon.stub(log, 'error');
      for (const calls of [
        [trxTransferCall(RECIPIENT, 5n), emptyCall(HOSTILE)],
        [
          trxTransferCall(RECIPIENT, 5n),
          {
            to: HOSTILE,
            value: 7n,
            data: new Uint8Array([1, 2, 3, 4]),
            tokenId: 0n,
            tokenValue: 0n,
          },
        ],
      ]) {
        const r = await transactionDecoder.decodeTransactionForApproval(
          payload(calls),
          'tron',
        );
        expect(r).to.deep.equal(generic);
      }
    });

    it('plain transfers are still summarised', async function () {
      const r = await transactionDecoder.decodeTransactionForApproval(
        payload([
          trc20TransferCall(USDT, RECIPIENT, 1_000_000n),
          trxTransferCall(RECIPIENT, 5n),
        ]),
        'tron',
      );
      expect(r).to.include({
        receiver: `${RECIPIENT} (+1 more)`,
        amount: '1',
        tokenSymbol: 'USDT',
      });
    });
  });

  // -------------------------------------------------------------------------
  describe('10. the vault lock outlives the acceptance or stops it', function () {
    it('stops (no broadcast) when the lock was taken over while the Op was being checked', async function () {
      const env = makeRuntime();
      const v = testVault();
      fund(env, v);
      // Another relay process takes the vault's lock over mid-acceptance
      // (ours had expired): `rates` runs after signing, before the record.
      env.rt.rates = () => {
        const lock = env.cols.reservations.docs.find(
          (d) => d.vault === v.vault && d.nonce === 'broadcast-lock',
        );
        lock.token = 'someone-else';
        return { trxUsd: 0.338, usdtUsd: 1 };
      };
      const r = await outcome(
        acceptAndBroadcast(
          env.rt,
          broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
        ),
      );
      expect(r.ok).to.equal(false);
      expect(r.error.message).to.match(/its lock was lost/);
      expect(r.error.refusal).to.equal('defer');
      expect(env.node.state.broadcasts).to.have.length(0);
      expect(env.cols.ops.docs).to.have.length(0);
      // The new holder's lock is not deleted by the loser.
      expect(
        env.cols.reservations.docs.filter((d) => d.nonce === 'broadcast-lock'),
      ).to.have.length(1);
    });

    it('extends its own lock while it works', async function () {
      const env = makeRuntime({ ...neverConfirm });
      const v = testVault();
      fund(env, v);
      let expiresDuring = 0;
      env.rt.rates = () => {
        // 2 minutes have passed since the lock was taken (TTL 3 minutes).
        env.clock.now += 120_000;
        return { trxUsd: 0.338, usdtUsd: 1 };
      };
      const realInsert = env.cols.ops.insertOne.bind(env.cols.ops);
      env.cols.ops.insertOne = async (doc) => {
        const lock = env.cols.reservations.docs.find(
          (d) => d.vault === v.vault && d.nonce === 'broadcast-lock',
        );
        expiresDuring = new Date(lock.expiresAt).getTime();
        return realInsert(doc);
      };
      // The Op's deadline is 1,000 s after NOW_MS: still valid.
      const r = await acceptAndBroadcast(
        env.rt,
        broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
      );
      expect(r.txid).to.match(/^[0-9a-f]{64}$/);
      // Renewed at the record: a full TTL from "now", not from the start.
      expect(expiresDuring).to.equal(NOW_MS + 120_000 + 180_000);
    });
  });

  // -------------------------------------------------------------------------
  describe('11. pause switch and structured refusals', function () {
    it('a paused chain refuses quote and broadcast (defer) and says so in the context', async function () {
      const env = makeRuntime({
        readControl: async () => ({ paused: true, reason: 'maintenance' }),
      });
      const v = testVault();
      fund(env, v);
      const q = await outcome(
        quoteWithRuntime(
          env.rt,
          {
            chain: 'tron',
            signers: [...v.config.signers],
            threshold: 2,
            calls: [],
          },
          { trusted: true },
        ),
      );
      expect(q.ok).to.equal(false);
      expect(q.error.message).to.equal(
        'TRON sponsorship is paused on tron: maintenance',
      );
      expect(q.error.refusal).to.equal('defer');
      const b = await outcome(
        acceptAndBroadcast(
          env.rt,
          broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
        ),
      );
      expect(b.ok).to.equal(false);
      expect(b.error.message).to.match(/TRON sponsorship is paused/);
      expect(env.node.state.broadcasts).to.have.length(0);
      const ctx = await getSponsorContextFresh('tron', env.rt);
      expect(ctx).to.include({
        enabled: false,
        paused: true,
        disabledReason: 'paused',
      });
    });

    it('reads the switch at most every 15 s', async function () {
      let reads = 0;
      let paused = false;
      const env = makeRuntime({
        readControl: async () => {
          reads += 1;
          return { paused, reason: '' };
        },
      });
      expect((await getSponsorContextFresh('tron', env.rt)).paused).to.equal(
        false,
      );
      paused = true;
      env.clock.now += CONTROL_CACHE_MS - 1;
      expect((await getSponsorContextFresh('tron', env.rt)).paused).to.equal(
        false,
      );
      expect(reads).to.equal(1);
      env.clock.now += 1;
      expect((await getSponsorContextFresh('tron', env.rt)).paused).to.equal(
        true,
      );
      expect(reads).to.equal(2);
      expect(CONTROL_CACHE_MS).to.equal(15_000);
    });

    it('a read error does not pause (and is logged); the kill switch still disables', async function () {
      const errors = sinon.stub(log, 'error');
      const env = makeRuntime({
        readControl: async () => {
          throw new Error('MongoNetworkError');
        },
        ...neverConfirm,
      });
      const v = testVault();
      fund(env, v);
      const ctx = await getSponsorContextFresh('tron', env.rt);
      expect(ctx).to.include({
        enabled: true,
        paused: false,
        disabledReason: null,
      });
      expect(errors.called).to.equal(true);
      const sent = await acceptAndBroadcast(
        env.rt,
        broadcastRequest(v, makeOp({ calls: trxCall, nonce: 1n })),
      );
      expect(sent.txid).to.match(/^[0-9a-f]{64}$/);
      env.rt.killSwitchOn = () => false;
      expect(
        (await getSponsorContextFresh('tron', env.rt)).disabledReason,
      ).to.equal('env');
    });

    it('disabledReason: env, not_deployed, no_relayer_keys', async function () {
      const off = makeRuntime({ killSwitchOn: () => false });
      expect(
        (await getSponsorContextFresh('tron', off.rt)).disabledReason,
      ).to.equal('env');
      const noKeys = makeRuntime({ relayers: [] });
      expect(
        (await getSponsorContextFresh('tron', noKeys.rt)).disabledReason,
      ).to.equal('no_relayer_keys');
      const undeployed = makeRuntime({
        network: { ...NETWORK, sponsor: null },
      });
      expect(
        (await getSponsorContextFresh('tron', undeployed.rt)).disabledReason,
      ).to.equal('not_deployed');
    });

    it('the synchronous hook context follows the switch (one call behind the cache)', async function () {
      const env = makeRuntime({
        readControl: async () => ({ paused: true, reason: 'x' }),
      });
      __setRuntimeForTests('tron', env.rt);
      getSponsorContext('tron'); // starts the read
      await new Promise((resolve) => setImmediate(resolve));
      expect(getSponsorContext('tron')).to.include({
        enabled: false,
        paused: true,
        disabledReason: 'paused',
      });
    });

    it('every error of the broadcast hook carries refusal: defer | requote | fail', async function () {
      sinon.stub(log, 'error');
      const env = makeRuntime({ ...neverConfirm });
      __setRuntimeForTests('tron', env.rt);
      const v = testVault();
      fund(env, v);
      // fail: the Op can never be sponsored.
      const bad = await outcome(
        broadcast(
          broadcastRequest(
            v,
            makeOp({
              calls: [approveCall(USDT, RECIPIENT, 1n)],
              nonce: 1n,
            }),
          ),
          { trusted: true },
        ),
      );
      expect(bad.error).to.be.instanceOf(TronSponsorRefusal);
      expect(bad.error.refusal).to.equal('fail');
      // requote: the fee no longer covers the cost.
      const cheap = await outcome(
        broadcast(
          broadcastRequest(
            v,
            makeOp({ calls: trxCall, nonce: 1n, feeAmount: 1_000n }),
          ),
          { trusted: true },
        ),
      );
      expect(cheap.error.refusal).to.equal('requote');
      // defer: the sponsor is off / the node refused / anything transient.
      env.node.state.broadcastReply = () => ({
        result: false,
        code: 'SERVER_BUSY',
        message: Buffer.from('busy').toString('hex'),
      });
      const node = await outcome(
        broadcast(broadcastRequest(v, makeOp({ calls: trxCall, nonce: 2n })), {
          trusted: true,
        }),
      );
      expect(node.error).to.not.be.instanceOf(TronSponsorRefusal);
      expect(node.error.message).to.match(/TRON broadcast refused/);
      expect(node.error.refusal).to.equal('defer');
      expect(refusalKindOf(new Error('socket hang up'))).to.equal('defer');
      env.rt.killSwitchOn = () => false;
      const off = await outcome(
        broadcast(broadcastRequest(v, makeOp({ calls: trxCall, nonce: 3n })), {
          trusted: true,
        }),
      );
      expect(off.error.refusal).to.equal('defer');
    });

    it('the HTTP error envelope carries the same field', async function () {
      sinon
        .stub(tronSponsorService, 'broadcast')
        .rejects(new TronSponsorRefusal('fee too low', 'requote'));
      const res = httpMocks.createResponse();
      await tronSponsorApi.postBroadcast(
        httpMocks.createRequest({
          method: 'POST',
          body: { chain: 'tron', signers: [], threshold: 1, op: {} },
        }),
        res,
      );
      const body = JSON.parse(res._getData());
      expect(body.status).to.equal('error');
      expect(body.data).to.include({
        name: 'TronSponsorRefusal',
        message: 'fee too low',
        refusal: 'requote',
      });
    });
  });
});
