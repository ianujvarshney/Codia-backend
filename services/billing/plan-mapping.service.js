'use strict';

/**
 * Resolve the authoritative checkout plan and Dodo product ID.
 * Uses the DB `plans.dodo_product_id` when populated and falls back to
 * configured env product IDs (`DODO_PRO_PRODUCT_ID` / `DODO_TEAM_PRODUCT_ID`).
 * Rejects mismatches where both DB and env define conflicting product IDs.
 */
async function resolveCheckoutPlan({ db, config, planCode }) {
  const planResult = await db.query(
    'SELECT id, code, dodo_product_id, ai_mode, features, quota, is_active FROM plans WHERE code = $1 AND is_active = TRUE LIMIT 1',
    [planCode]
  );
  if (planResult.rowCount === 0) {
    return { status: 'plan_unavailable', planRow: null, productId: null };
  }

  const planRow = planResult.rows[0];
  const envProductId = getConfiguredProductIdForPlan(config, planRow.code);

  if (planRow.dodo_product_id && envProductId && planRow.dodo_product_id !== envProductId) {
    return { status: 'product_mismatch', planRow, productId: null };
  }

  const productId = planRow.dodo_product_id || envProductId || null;
  if (!productId) {
    return { status: 'product_unconfigured', planRow, productId: null };
  }

  return { status: 'ok', planRow, productId };
}

function getConfiguredProductIdForPlan(config, planCode) {
  if (!config?.dodo) return null;
  if (planCode === 'pro') return config.dodo.proProductId || null;
  if (planCode === 'team') return config.dodo.teamProductId || null;
  return null;
}

function getConfiguredPlanCodeForProductId(config, productId) {
  if (!productId || !config?.dodo) return null;
  if (config.dodo.proProductId && config.dodo.proProductId === productId) return 'pro';
  if (config.dodo.teamProductId && config.dodo.teamProductId === productId) return 'team';
  return null;
}

/**
 * Resolve the authoritative plan row for an incoming Dodo webhook.
 * Checks DB `plans.dodo_product_id` first, then env-mapped product IDs (`pro`/`team`).
 * Never silently downgrades an unmatched non-empty `productId` to `'free'`.
 */
async function resolveWebhookPlan({ db, config, productId, existingPlanId = null }) {
  if (productId) {
    const byProduct = await db.query(
      'SELECT id, code, dodo_product_id, ai_mode, features, quota, is_active FROM plans WHERE dodo_product_id = $1 LIMIT 1',
      [productId]
    );
    if (byProduct.rowCount > 0) {
      return byProduct.rows[0];
    }

    const envPlanCode = getConfiguredPlanCodeForProductId(config, productId);
    if (envPlanCode) {
      const byCode = await db.query(
        'SELECT id, code, dodo_product_id, ai_mode, features, quota, is_active FROM plans WHERE code = $1 LIMIT 1',
        [envPlanCode]
      );
      if (byCode.rowCount > 0) {
        const candidate = byCode.rows[0];
        if (!candidate.dodo_product_id || candidate.dodo_product_id === productId) {
          return candidate;
        }
      }
    }

    return null;
  }

  if (existingPlanId) {
    const byId = await db.query(
      'SELECT id, code, dodo_product_id, ai_mode, features, quota, is_active FROM plans WHERE id = $1 LIMIT 1',
      [existingPlanId]
    );
    if (byId.rowCount > 0) {
      return byId.rows[0];
    }
  }

  return null;
}

module.exports = {
  getConfiguredProductIdForPlan,
  getConfiguredPlanCodeForProductId,
  resolveCheckoutPlan,
  resolveWebhookPlan,
};
