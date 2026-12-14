'use strict';

require('dotenv').config({ quiet: true });

const { loadConfig } = require('./config/env');
const { createPool } = require('./db/pool');
const { createLogger } = require('./services/logger.service');
const { createApp } = require('./app');

function startServer() {
  const logger = createLogger();
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  const app = createApp({ config, pool, services: { logger } });

  const server = app.listen(config.port, () => {
    logger.info('CodiaBackend listening', {
      port: config.port,
      nodeEnv: config.nodeEnv,
      dodoEnv: config.dodo.environment,
    });
  });

  const shutdown = async () => {
    server.close(async () => {
      await pool.end().catch(() => {});
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { app, server, pool };
}

if (require.main === module) {
  startServer();
}

module.exports = {
  startServer,
};
