'use strict';

require('dotenv').config({ quiet: true });

const { loadConfig } = require('./config/env');
const { createPool } = require('./db/pool');
const { createLogger } = require('./services/logger.service');
const { createDbKeepAliveService } = require('./services/db/db-keepalive.service');
const { createApp } = require('./app');

function startServer() {
  const logger = createLogger();
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  const dbKeepAlive = createDbKeepAliveService({
    pool,
    supabaseUrl: config.supabase?.url || null,
    supabaseApiKey: config.supabase?.restKey || null,
    intervalHours: config.dbKeepAlive?.intervalHours ?? 72,
    enabled: config.dbKeepAlive?.enabled !== false,
    logger,
  });
  const app = createApp({ config, pool, services: { logger } });

  const server = app.listen(config.port, () => {
    logger.info('CodiaBackend listening', {
      port: config.port,
      nodeEnv: config.nodeEnv,
      dodoEnv: config.dodo.environment,
    });
    dbKeepAlive.start({ pingOnStart: true });
  });

  const shutdown = async () => {
    dbKeepAlive.stop();
    server.close(async () => {
      await pool.end().catch(() => {});
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { app, server, pool, dbKeepAlive };
}

if (require.main === module) {
  startServer();
}

module.exports = {
  startServer,
};
