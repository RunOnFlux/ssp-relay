// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck test suite
//
// POST /v1/tron/broadcast is strictly WK-authenticated (no legacy mode): the
// REAL route chain from src/routes.ts is run here — its auth middleware and
// its handler — with a request signed exactly the way SSP Key signs it
// (ssp-key authenticateTronBroadcastBody → createWkAuth('action', …) over
// {chain, signers, threshold, op, signatures, wkIdentity}).
import { expect } from 'chai';
import sinon from 'sinon';
import httpMocks from 'node-mocks-http';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import utxolib from '@runonflux/utxo-lib';
import bitcoinMessage from 'bitcoinjs-message';
import routes from '../../src/routes';
import {
  requireWkIdentityAuth,
  requireWkIdentityAuthLegacyGated,
} from '../../src/middleware/authMiddleware';
import {
  deriveP2WSHAddress,
  createSignaturePayload,
  resetNonceCache,
} from '../../src/lib/identityAuth';
import tronSponsorService from '../../src/services/tronSponsorService';
import log from '../../src/lib/log';
import { vectors } from '../helpers/tronRuntime';

// Same 2-of-2 WK fixtures as authMiddleware.spec.ts.
const TEST_PRIVATE_KEY_WIF =
  'L1TnU2zbNaAqMoVh65Cyvmcjzbrj41Gs9iTLcWbpJCMynXuap6UN';
const TEST_PUBLIC_KEY =
  '0278d4aa2a1c643fc68a0de5454e47c520cf59643526474e63b320144de9e0d59a';
const TEST_PUBKEY_2 =
  '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

function witnessScriptHex() {
  const pubKeys = [TEST_PUBLIC_KEY, TEST_PUBKEY_2]
    .sort()
    .map((pk) => Buffer.from(pk, 'hex'));
  return Buffer.from(
    utxolib.script.multisig.output.encode(2, pubKeys),
  ).toString('hex');
}

const LEAF = vectors.consumer.leaves['0-0'];
const V = vectors.consumerOp;

/** The five payload fields, in the order SSP Key builds them. */
function payloadFields() {
  return {
    chain: 'tron',
    signers: [...LEAF.signers],
    threshold: 2,
    op: JSON.parse(JSON.stringify(V.op)),
    signatures: [V.walletSignature, V.keySignature],
  };
}

/**
 * What SSP Key posts: `{...payload, wkIdentity}` hashed as
 * sha256(JSON.stringify(thatObject)), the hash signed inside an 'action'
 * payload, and the four auth fields merged in AFTER the signed fields.
 */
function keySignedBody(action = 'action') {
  const witnessScript = witnessScriptHex();
  const wkIdentity = deriveP2WSHAddress(witnessScript, 'mainnet');
  const signedBody = { ...payloadFields(), wkIdentity };
  const bodyHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(signedBody))
    .digest('hex');
  const message = JSON.stringify(
    createSignaturePayload(action, wkIdentity, bodyHash),
  );
  const keyPair = utxolib.ECPair.fromWIF(
    TEST_PRIVATE_KEY_WIF,
    utxolib.networks.bitcoin,
  );
  const signature = bitcoinMessage
    .sign(message, keyPair.d.toBuffer(32), keyPair.compressed)
    .toString('base64');
  return {
    ...signedBody,
    signature,
    message,
    publicKey: TEST_PUBLIC_KEY,
    witnessScript,
  };
}

/** The handlers src/routes.ts registers for POST /v1/tron/broadcast. */
function broadcastRouteChain() {
  const posts = new Map();
  const noop = () => undefined;
  const app = new Proxy(
    {},
    {
      get: (_t, method) =>
        method === 'post'
          ? (path, ...handlers) => posts.set(path, handlers)
          : noop,
    },
  );
  routes(app);
  return posts.get('/v1/tron/broadcast');
}

/** Run the chain after the per-IP rate limiter, as express would. */
async function post(chain, body) {
  // The body crosses the wire as JSON, exactly like a real request.
  const req = httpMocks.createRequest({
    method: 'POST',
    url: '/v1/tron/broadcast',
    body: JSON.parse(JSON.stringify(body)),
  });
  const res = httpMocks.createResponse({ eventEmitter: EventEmitter, req });
  const handlers = chain.slice(1);
  let i = 0;
  const next = async () => {
    const h = handlers[i++];
    if (h) await h(req, res, next);
  };
  await next();
  // The final handler is async and not awaited by the route: let it settle.
  for (let k = 0; k < 20 && !res.writableEnded; k++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { status: res.statusCode, body: JSON.parse(res._getData()) };
}

describe('POST /v1/tron/broadcast — strict WK auth on the real route', function () {
  let chain;
  let service;
  let savedMode;

  before(function () {
    chain = broadcastRouteChain();
  });

  beforeEach(function () {
    resetNonceCache();
    savedMode = process.env.RELAY_LEGACY_UNAUTH_MODE;
    // The most permissive legacy setting: it must make no difference here.
    process.env.RELAY_LEGACY_UNAUTH_MODE = 'log';
    sinon.stub(log, 'info');
    sinon.stub(log, 'warn');
    service = sinon
      .stub(tronSponsorService, 'broadcast')
      .resolves({ txid: 'ab'.repeat(32) });
  });

  afterEach(function () {
    sinon.restore();
    if (savedMode === undefined) delete process.env.RELAY_LEGACY_UNAUTH_MODE;
    else process.env.RELAY_LEGACY_UNAUTH_MODE = savedMode;
  });

  it('is registered as limiter → requireWkIdentityAuth → handler (not the legacy gate)', function () {
    expect(chain).to.have.length(3);
    expect(chain[1]).to.equal(requireWkIdentityAuth);
    expect(chain[1]).to.not.equal(requireWkIdentityAuthLegacyGated);
  });

  it('refuses an unsigned request, even with RELAY_LEGACY_UNAUTH_MODE=log', async function () {
    const r = await post(chain, payloadFields());
    expect(r.status).to.equal(401);
    expect(r.body.status).to.equal('error');
    expect(r.body.data.code).to.equal('AUTH_REQUIRED');
    expect(service.called).to.equal(false);
    // ... and with an identity but no signature.
    const named = await post(chain, {
      ...payloadFields(),
      wkIdentity: keySignedBody().wkIdentity,
    });
    expect(named.status).to.equal(401);
    expect(service.called).to.equal(false);
  });

  it('accepts the request SSP Key signs and hands the service only the five payload fields', async function () {
    const r = await post(chain, keySignedBody());
    expect(r.status).to.equal(200);
    expect(r.body).to.deep.equal({
      status: 'success',
      data: { txid: 'ab'.repeat(32) },
    });
    expect(service.calledOnce).to.equal(true);
    const [request, opts] = service.firstCall.args;
    expect(request).to.deep.equal(payloadFields());
    // No auth material and no wkIdentity reaches the sponsor service.
    expect(Object.keys(request)).to.deep.equal([
      'chain',
      'signers',
      'threshold',
      'op',
      'signatures',
    ]);
    expect(opts).to.have.keys(['clientKey']);
    expect(opts.trusted).to.equal(undefined);
  });

  it('refuses a signed request whose body was changed after signing (any field)', async function () {
    const tampering = [
      (b) => {
        b.op.fee.amount = '1';
      },
      (b) => {
        b.op.calls[0].to = LEAF.signers[0];
      },
      (b) => {
        b.signatures = [b.signatures[1], b.signatures[0]];
      },
      (b) => {
        b.signers = [b.signers[1], b.signers[0]];
      },
      (b) => {
        b.threshold = 1;
      },
      (b) => {
        b.chain = 'tronNile';
      },
      (b) => {
        b.extra = 'field';
      },
    ];
    for (const change of tampering) {
      resetNonceCache();
      const body = keySignedBody();
      change(body);
      const r = await post(chain, body);
      expect(r.status).to.equal(401);
      expect(r.body.data.code).to.equal('AUTH_BODY_HASH_MISMATCH');
    }
    expect(service.called).to.equal(false);
  });

  it('refuses another identity under the same signature, a foreign action, and a replay', async function () {
    const other = keySignedBody();
    other.wkIdentity = 'bc1qexamplewkidentity000000000000000000000';
    expect((await post(chain, other)).status).to.equal(401);

    // A signature made for another endpoint (/v1/token signs 'token').
    resetNonceCache();
    const foreign = await post(chain, keySignedBody('token'));
    expect(foreign.status).to.equal(401);
    expect(foreign.body.data.code).to.equal('AUTH_ACTION_MISMATCH');
    expect(service.called).to.equal(false);

    // A byte-identical resend (a client retry) is acknowledged by the auth
    // layer; the sponsor's digest dedupe then returns the same txid. A
    // DIFFERENT body under that spent signature is refused.
    resetNonceCache();
    const body = keySignedBody();
    expect((await post(chain, body)).status).to.equal(200);
    const calls = service.callCount;
    const reused = { ...body, threshold: 1 };
    expect((await post(chain, reused)).status).to.equal(401);
    expect(service.callCount).to.equal(calls);
  });

  it('the enterprise hook path is in-process and needs no HTTP auth', async function () {
    sinon.restore();
    sinon.stub(log, 'error');
    // The hook calls the service directly (enterpriseHooks: broadcast(req,
    // { trusted: true })); a refusal comes from the acceptance rule, never
    // from authentication.
    let err;
    try {
      await tronSponsorService.broadcast(
        { ...payloadFields(), chain: 'tron' },
        { trusted: true },
      );
    } catch (e) {
      err = e;
    }
    expect(err).to.be.instanceOf(Error);
    expect(err.name).to.equal('TronSponsorRefusal');
    expect(err.message).to.not.match(/auth/i);
  });
});
