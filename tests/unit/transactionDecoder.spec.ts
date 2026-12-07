// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck test suite
import { expect } from 'chai';
import utxolib from '@runonflux/utxo-lib';
import transactionDecoder from '../../src/services/transactionDecoder';
import {
  buildOp,
  fromHex20,
  opToJson,
  trc20TransferCall,
  trxFee,
  trxTransferCall,
} from '@runonflux/tron-multisig';
import tronVectors from '../fixtures/tron-ssp-vectors.json';

const rawTxSepolia = {
  id: '0x8b18236447c918b3b217da857a787a7561313b730374430596eaa6f9c2d0ee16',
  opHash: '0xc195efc3bf3541c0e4b75591c0a8bf36484fef6ef6feb85f501ed1b4daa4ba68',
  userOpRequest: {
    sender: '0xd447BA08b0d395fCAd6e480d270529c932289Ce1',
    nonce: '0x14',
    initCode: '0x',
    callData:
      '0xb61d27f600000000000000000000000066324ee406ccccdddad7f510a61af22dec391606000000000000000000000000000000000000000000000000016345785d8a000000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000000',
    callGasLimit: '0x6a02',
    verificationGasLimit: '0x13d5a',
    preVerificationGas: '0xfa5c',
    maxFeePerGas: '0x7309fdd1',
    maxPriorityFeePerGas: '0x59682f00',
    paymasterAndData: '0x',
    signature:
      '0xfffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c',
  },
  combinedPubKey:
    '03b0177e3dbfa2d2460721bc1f32c80576b7adfd7ab4a899c0065879ef95296acb',
  publicKeys: {
    '0x300429d8ef26b7264fab66d9368958d0e99e3f1f':
      '02e10148f9606cfc52d5a3a5d61fb3640d5f135266f32ac0b3dceff438c3f0bd52',
    '0x24c752b40767088059fc4d4be4fe4f52facbac57':
      '032f320a64727d2d23ccd6caa40af5f2700dc3265143d275beaf04194166b6756e',
  },
  publicNonces: {
    '0x300429d8ef26b7264fab66d9368958d0e99e3f1f': {
      kPublic:
        '022f8178611318387a91b287a5942278fb2f66942dfa72f2fdae5a2de4ba2a5e62',
      kTwoPublic:
        '037a0ba8f0d247907508520ba7df81a31c3f084eb2648f566c8ad902af7a798d63',
    },
    '0x24c752b40767088059fc4d4be4fe4f52facbac57': {
      kPublic:
        '03d0976461943725f33309ff56605784ad7c8d3e2b7a82c45c5df6151d9aed1149',
      kTwoPublic:
        '03d4f0e6406c080882c5574297c01ffd26aed8ca3f0cad34258592acf74d314650',
    },
  },
  signatures: {
    '0x300429d8ef26b7264fab66d9368958d0e99e3f1f': {
      finalPublicNonce:
        '037cde1f949b8c62d815da75d6082718538d0ef68b3819bdde4b7ec3afd5c26c91',
      challenge:
        '659c5592db35c0b52ec11487d92feb627d7b51d1f0a8fe1451f148726e59871d',
      signature:
        'e1f70aa45833fdd10fe3b254d9e5b173988c1c9c4e91c8b6220ad9314a39621e',
    },
  },
};

describe('Transaction Decoder', function () {
  describe('Decode Transaction: Correctly verifies action', function () {
    it('should return error result if raw tx is empty', async function () {
      const response = await transactionDecoder.decodeTransactionForApproval(
        {},
      );
      expect(response).to.deep.equal({
        amount: 'decodingError',
        receiver: 'decodingError',
        tokenSymbol: 'decodingError',
      });
    });

    it('should return error result if raw tx is undefined', async function () {
      const response =
        await transactionDecoder.decodeTransactionForApproval(undefined);
      expect(response).to.deep.equal({
        amount: 'decodingError',
        receiver: 'decodingError',
        tokenSymbol: 'decodingError',
      });
    });

    it('should return error result if raw tx is null', async function () {
      const response =
        await transactionDecoder.decodeTransactionForApproval(null);
      expect(response).to.deep.equal({
        amount: 'decodingError',
        receiver: 'decodingError',
        tokenSymbol: 'decodingError',
      });
    });

    it('should return successful result if raw tx is valid for sepolia', async function () {
      const response = await transactionDecoder.decodeTransactionForApproval(
        JSON.stringify(rawTxSepolia),
        'sepolia',
      );
      expect(response).to.deep.equal({
        amount: '0.1',
        data: '',
        fee: '591584934602552',
        receiver: '0x66324EE406cCccdDdAd7f510a61Af22DeC391606',
        sender: '0xd447BA08b0d395fCAd6e480d270529c932289Ce1',
        token: '',
        tokenSymbol: 'TEST-ETH',
      });
    });
  });

  // Wallet → Key approval: the relay decodes the partially signed (wallet
  // only) transaction for the push notification.
  describe('Decode Transaction: Zcash-family (NU7)', function () {
    function partiallySigned(libid, version, groupId, amounts) {
      const network = utxolib.networks[libid];
      const kpWallet = utxolib.ECPair.makeRandom({ network });
      const kpKey = utxolib.ECPair.makeRandom({ network });
      const redeemScript = utxolib.script.multisig.output.encode(2, [
        kpWallet.getPublicKeyBuffer(),
        kpKey.getPublicKeyBuffer(),
      ]);
      const vaultSpk = utxolib.script.scriptHash.output.encode(
        utxolib.crypto.hash160(redeemScript),
      );
      const recipientSpk = utxolib.script.scriptHash.output.encode(
        Buffer.alloc(20, 9),
      );
      const txb = new utxolib.TransactionBuilder(network);
      txb.setVersion(version);
      txb.setVersionGroupId(groupId);
      amounts.forEach((_, i) => txb.addInput('ab'.repeat(32), i));
      txb.addOutput(recipientSpk, 123450000);
      txb.addOutput(vaultSpk, 1000000);
      if (version >= 5) {
        txb.setPrevouts(amounts.map((value) => ({ value, script: vaultSpk })));
      }
      amounts.forEach((amount, vin) => {
        txb.sign(vin, kpWallet, redeemScript, 1, amount);
      });
      return {
        hex: txb.buildIncomplete().toHex(),
        recipient: utxolib.address.fromOutputScript(recipientSpk, network),
      };
    }

    it('decodes a ZEC v5 (ZIP 225) transaction', async function () {
      const { hex, recipient } = partiallySigned(
        'zcash',
        5,
        0x26a7270a,
        [100000000, 25000000],
      );
      expect(hex.slice(0, 24)).to.equal('050000800a27a726d90a1977');
      const response = await transactionDecoder.decodeTransactionForApproval(
        hex,
        'zec',
      );
      expect(response).to.deep.equal({
        receiver: recipient,
        amount: '1.2345',
        tokenSymbol: 'ZEC',
      });
    });

    it('still decodes a Flux v4 transaction', async function () {
      const { hex, recipient } = partiallySigned(
        'flux',
        4,
        0x892f2085,
        [200000000],
      );
      expect(hex.slice(0, 16)).to.equal('0400008085202f89');
      const response = await transactionDecoder.decodeTransactionForApproval(
        hex,
        'flux',
      );
      expect(response).to.deep.equal({
        receiver: recipient,
        amount: '1.2345',
        tokenSymbol: 'FLUX',
      });
    });
  });

  describe('TRON ssp-tron-op payloads', function () {
    const LEAF = tronVectors.consumer.leaves['0-0'];
    const V = tronVectors.consumerOp;
    const RECIPIENT = fromHex20('0x4a444867aba3ad826169f44898662403de1c47bf');

    function payload(op, network = 'mainnet') {
      return JSON.stringify({
        format: 'ssp-tron-op',
        version: 1,
        network,
        vault: LEAF.address,
        signers: LEAF.signers,
        threshold: 2,
        op,
        walletSignature: V.walletSignature,
      });
    }

    function opJson(calls) {
      return opToJson(
        buildOp({
          calls,
          nonce: 1n,
          deadline: 1790000000n,
          fee: trxFee(6_300_000n, V.op.fee.recipient),
        }),
      );
    }

    it('decodes the vectors Op: 25 USDT (6 dp) to the recipient, fee not shown', async function () {
      const r = await transactionDecoder.decodeTransactionForApproval(
        payload(V.op),
        'tron',
      );
      expect(r).to.deep.equal({
        receiver: RECIPIENT,
        amount: '25',
        tokenSymbol: 'USDT',
        token: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      });
    });

    it('decodes a TRX transfer with 6 decimals (never 8)', async function () {
      const r = await transactionDecoder.decodeTransactionForApproval(
        payload(opJson([trxTransferCall(RECIPIENT, 1_500_000n)])),
        'tron',
      );
      expect(r).to.deep.equal({
        receiver: RECIPIENT,
        amount: '1.5',
        tokenSymbol: 'TRX',
        token: '',
      });
    });

    it('summarises a batch as the first recipient (+N more)', async function () {
      const r = await transactionDecoder.decodeTransactionForApproval(
        payload(
          opJson([
            trc20TransferCall(
              'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
              RECIPIENT,
              1_000_000n,
            ),
            trxTransferCall(RECIPIENT, 1n),
            trxTransferCall(RECIPIENT, 2n),
          ]),
        ),
        'tron',
      );
      expect(r.receiver).to.equal(`${RECIPIENT} (+2 more)`);
      expect(r.amount).to.equal('1');
    });

    it('uses the Nile token list on tronNile', async function () {
      const r = await transactionDecoder.decodeTransactionForApproval(
        payload(
          opJson([
            trc20TransferCall(
              'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf',
              RECIPIENT,
              2_000_000n,
            ),
          ]),
          'nile',
        ),
        'tronNile',
      );
      expect(r).to.include({ amount: '2', tokenSymbol: 'USDT' });
    });

    it('returns decodingError for a payload that is not an ssp-tron-op', async function () {
      const r = await transactionDecoder.decodeTransactionForApproval(
        '0200000001abcdef',
        'tron',
      );
      expect(r).to.deep.equal({
        receiver: 'decodingError',
        amount: 'decodingError',
        tokenSymbol: 'decodingError',
      });
    });
  });
});
