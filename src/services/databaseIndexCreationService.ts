import config from 'config';

import serviceHelper from './serviceHelper';
import enterpriseHooks from './enterpriseHooks';
import ratesService from './ratesService';
import log from '../lib/log';
import { ensureTronIndexes, setTronIndexFailure } from './tronSponsorService';

async function doIndexes() {
  let tronIndexesAttempted = false;
  try {
    log.info('Creating collection indexes');
    const db = await serviceHelper.databaseConnection();
    const database = db.db(config.database.database);

    await database
      .collection(config.collections.v1sync)
      .createIndex({ walletIdentity: 1 }); // for querying paritcular id
    await database
      .collection(config.collections.v1sync)
      .createIndex({ createdAt: 1 }, { expireAfterSeconds: 900 });
    await database
      .collection(config.collections.v1action)
      .createIndex({ wkIdentity: 1 }); // for querying paritcular id
    await database
      .collection(config.collections.v1action)
      .createIndex({ createdAt: 1 }, { expireAfterSeconds: 900 });
    await database
      .collection(config.collections.v1token)
      .createIndex({ wkIdentity: 1 }); // for querying paritcular id
    await database
      .collection(config.collections.v1token)
      .createIndex({ keyToken: 1 }); // for querying paritcular token
    await database
      .collection(config.collections.v1recoverypub)
      .createIndex({ wkIdentity: 1 }, { unique: true }); // one per identity, no expiry

    // TRON sponsor. Never throws, so a failure here can never skip the
    // enterprise hook initialisation below; it turns TRON sponsoring off
    // instead (the indexes are the sponsor's locks).
    tronIndexesAttempted = true;
    await ensureTronIndexes(database);

    // Initialize enterprise hooks (loads enterprise module if installed)
    await enterpriseHooks.init({
      db: database,
      config,
      ratesService,
      coingeckoApiKey: (config as { keys?: { coingecko?: string } }).keys
        ?.coingecko,
    });

    log.info('Collection indexes created.');
  } catch (error) {
    log.error(error); // failiure is ok, continue
    if (!tronIndexesAttempted) {
      // The database (or an earlier index) failed before the TRON indexes
      // were even tried: the sponsor has no locks, so it stays off.
      setTronIndexFailure(
        'index creation did not reach the TRON sponsor indexes',
      );
    }
  }
}

export default {
  doIndexes,
};
