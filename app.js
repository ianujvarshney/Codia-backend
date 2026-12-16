'use strict';

const express = require('express');
const { createLogger } = require('./services/logger.service');
const { createSecurityMiddleware } = require('./middleware/security.middleware');
const { createRateLimiter } = require('./middleware/rate-limit.middleware');
const { createAuthMiddleware } = require('./middleware/auth.middleware');
const { createErrorMiddleware } = require('./middleware/error.middleware');
const { createSupabaseAuthService } = require('./services/auth/supabase-auth.service');
const { createDodoClient } = require('./services/billing/dodo-client.service');
const { createWebhookService } = require('./services/billing/webhook.service');
const { createEntitlementService } = require('./services/entitlements/entitlement.service');
const { createQuotaService } = require('./services/ai/quota.service');
const { createManagedAiProviderService } = require('./services/ai/ai-provider.service');
const { createHistoryService } = require('./services/dashboard/history.service');
const { createSessionService } = require('./services/dashboard/session.service');
const { createContextService } = require('./services/dashboard/context.service');
const { createHealthRouter } = require('./routes/health.routes');
const { createAuthRouter } = require('./routes/auth.routes');
const { createBillingRouter } = require('./routes/billing.routes');
const { createEntitlementRouter } = require('./routes/entitlement.routes');
const { createWebhookRouter } = require('./routes/webhook.routes');
const { createAiRouter } = require('./routes/ai.routes');
const { createDashboardRouter } = require('./routes/dashboard.routes');
const { createPublicRouter } = require('./routes/public.routes');

function createApp({ config, pool, services = {} }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy ?? false);

  const logger = services.logger || createLogger();
  const authService = services.authService || createSupabaseAuthService(config);
  const dodoClient = services.dodoClient || createDodoClient(config);
  const entitlementService = services.entitlementService || createEntitlementService({ pool, config });
  const webhookService = services.webhookService || createWebhookService({ pool, config, logger });
  const quotaService = services.quotaService || createQuotaService({ pool, config });
  const aiProviderService = services.aiProviderService || createManagedAiProviderService(config);
  const historyService = services.historyService || createHistoryService({ pool, quotaService });
  const sessionService = services.sessionService || createSessionService({ pool, quotaService, aiProviderService });
  const contextService = services.contextService || createContextService({ pool });

  const requireAuth = createAuthMiddleware({ authService, pool });
  const preAuthRateLimit = createRateLimiter({
    windowMs: 60_000,
    max: services.rateLimits?.preAuthMax ?? 60,
    keyPrefix: 'preauth-ip',
  });

  app.use(createSecurityMiddleware(config));

  // Mount raw-body webhook route BEFORE express.json() so HMAC verifies exact incoming bytes
  app.use('/v1/webhooks', createWebhookRouter({ webhookService }));

  // Mount /v1/ai with its own bounded 6mb JSON limit for optional screenshots
  app.use('/v1/ai', createAiRouter({
    requireAuth,
    quotaService,
    aiProviderService,
    historyService,
    contextService,
    preAuthRateLimit,
    logger,
  }));

  // Mount /v1/dashboard before global 32kb parser so /context accepts full 44k context and /context/extract-resume accepts PDF/DOCX payloads
  app.use('/v1/dashboard', createDashboardRouter({
    requireAuth,
    historyService,
    sessionService,
    contextService,
    preAuthRateLimit,
  }));

  app.use(express.json({ limit: '32kb' }));

  app.use('/health', createHealthRouter());
  app.use('/v1/auth', createAuthRouter({ requireAuth, preAuthRateLimit }));
  app.use('/v1/billing', createBillingRouter({ config, pool, requireAuth, dodoClient, preAuthRateLimit, logger }));
  app.use('/v1/entitlements', createEntitlementRouter({ requireAuth, entitlementService, preAuthRateLimit }));
  app.use('/v1/public', createPublicRouter({ sessionService, preAuthRateLimit }));

  app.use((_req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found.',
      },
    });
  });

  app.use(createErrorMiddleware(logger));

  return app;
}

module.exports = {
  createApp,
};
