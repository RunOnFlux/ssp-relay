import { expect } from 'chai';
import { redactSecrets } from '../../src/lib/log';

describe('log redaction', function () {
  it('masks an Alchemy key in the URL path', function () {
    const msg =
      'processing response error (url="https://base-mainnet.g.alchemy.com/v2/alch_AbC123xyz-_9", code=SERVER_ERROR)';
    const out = redactSecrets(msg);
    expect(out).to.not.contain('alch_AbC123xyz-_9');
    expect(out).to.contain('https://base-mainnet.g.alchemy.com/v2/[redacted]"');
  });

  it('masks keys in Alchemy NFT and v3 paths', function () {
    expect(
      redactSecrets(
        'https://eth-mainnet.g.alchemy.com/nft/v3/secretKey123/getNFTs',
      ),
    ).to.equal('https://eth-mainnet.g.alchemy.com/nft/v3/[redacted]/getNFTs');
  });

  it('masks api keys in query parameters and keeps other parameters', function () {
    const out = redactSecrets(
      'GET https://rpc.etherspot.io/v1/8453?api-key=etherspot_secret&chain=1 and https://api.etherscan.io/v2/api?module=account&apikey=SCANKEY',
    );
    expect(out).to.not.contain('etherspot_secret');
    expect(out).to.not.contain('SCANKEY');
    expect(out).to.contain('?api-key=[redacted]&chain=1');
    expect(out).to.contain('&apikey=[redacted]');
  });

  it('leaves ordinary messages unchanged', function () {
    const msg =
      '[FEES] blockcypher.com failed: Request failed with status code 429';
    expect(redactSecrets(msg)).to.equal(msg);
  });
});
