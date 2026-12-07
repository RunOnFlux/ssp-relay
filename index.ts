import http from 'http';
import config from './config/default';
import app from './src/lib/server';
import log from './src/lib/log';
import socket from './src/lib/socket';
import {
  setupGracefulShutdown,
  registerShutdownDependency,
} from './src/lib/shutdown';

import serviceHelper from './src/services/serviceHelper';
import databaseService from './src/services/databaseIndexCreationService';
import ratesService from './src/services/ratesService';
import networkFeesService from './src/services/networkFeesService';
import { startOnrampAvailability } from './src/services/onrampAvailabilityService';
import { logPaymasterStatus } from './src/services/solPaymasterService';
import { logAuthModeBanner } from './src/middleware/authMiddleware';
import { logEvmCallGuardModeBanner } from './src/lib/evmCallGuard';
import {
  assertTronConfig,
  logTronSponsorStatus,
} from './src/services/tronSponsorService';

async function startServer() {
  try {
    log.info('Starting SSP Relay server');
    logAuthModeBanner();
    logEvmCallGuardModeBanner();

    // Setup graceful shutdown handlers first
    setupGracefulShutdown();

    // TRON deployment overrides may only fill values the SDK has as null; a
    // conflicting pinned value must stop the relay before it serves anything.
    assertTronConfig();

    // Initialize database connection
    log.info('Connecting to database');
    await serviceHelper.initiateDB();
    const dbConnection = await serviceHelper.databaseConnection();
    registerShutdownDependency('dbConnection', dbConnection);
    log.info('Database connected successfully');

    // Create database indexes
    log.info('Creating database indexes');
    await databaseService.doIndexes();
    log.info('Database indexes created');

    // Create HTTP server
    const server = http.createServer(app);

    // Initialize Socket.IO servers
    log.info('Initializing Socket.IO servers');
    const ioKey = socket.initIOKey(server);
    const ioWallet = socket.initIOWallet(server);
    registerShutdownDependency('ioKey', ioKey);
    registerShutdownDependency('ioWallet', ioWallet);
    log.info('Socket.IO servers initialized');

    // Initialize background services
    log.info('Initializing background services');
    ratesService.initRates();
    networkFeesService.fetchFees();
    startOnrampAvailability();
    log.info('Background services initialized');

    // Start HTTP server
    await new Promise<void>((resolve, reject) => {
      server.listen(config.server.port, () => {
        log.info(
          `SSP Relay started successfully on port ${config.server.port}`,
        );
        resolve();
      });

      server.on('error', (error) => {
        log.error(error);
        reject(error);
      });
    });

    registerShutdownDependency('httpServer', server);

    // Solana paymaster startup banner — fire-and-forget, balance lookup
    // shouldn't block server readiness.
    logPaymasterStatus().catch((e) => log.error(e));
    // TRON sponsor startup banner (+ resumes confirmation of broadcasts a
    // restart left unsettled). Fire-and-forget like the Solana one.
    logTronSponsorStatus().catch((e) => log.error(e));
  } catch (error) {
    log.error(error);
    process.exit(1);
  }
}

// Start the server
startServer();
