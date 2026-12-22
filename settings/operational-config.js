const express = require('express');
const { INCIDENT_RULES, AI_MODEL } = require('../operational-rules');
const { PATROL_TIMING } = require('../patrol/lifecycle');
const { currentNotificationValues } = require('./notification-history');
const SETTINGS_READ_PERMISSIONS = Object.freeze([
  'dashboard.view', 'incidents.view', 'sites.view', 'guards.view', 'patrols.view',
  'alerts.view', 'users.view', 'roles.view', 'system_status.tenant',
  'temporary_access.manage', 'patrols.correct',
]);
function operationalConfig(companyId, env = {}) {
  return {
    status: 'ok', contract_version: 1, scope: 'tenant', company_id: Number(companyId),
    incident_rules: { ...INCIDENT_RULES, management: 'protected_read_only', transitionMechanism: 'guard_operational_monitor' },
    notifications: {
      dashboard: { in_app: { implemented: true, enabled: null, operational_status: 'unknown', mechanism: 'authenticated_polling' },
        desktop: { implemented: false, enabled: null }, sound: { implemented: false, enabled: null } },
      guard: { push: { implemented: true }, patrol_reminders: { implemented: true,
        reminder_minutes_before: PATROL_TIMING.revealMinutesBefore,
        scan_open_minutes_before: PATROL_TIMING.scanOpenMinutesBefore } },
    },
    ai: { provider: 'OpenAI', api_configured: Boolean(env.OPENAI_API_KEY), model: AI_MODEL,
      intake: 'limited', auto_summary: 'not_integrated', operational_status: 'unknown',
      content_policy: 'existing_generic_event_only', enabled: null },
  };
}
function legacyConfig(env = {}) {
  return { status: 'ok',
    incident_rules: { timeline_reset: `${INCIDENT_RULES.resolvedTimelineVisibilityHours} hours`,
      default_priority: INCIDENT_RULES.defaultPanicPriority, ai_intake: 'Limited' },
    guard_sessions: { heartbeat: env.GUARD_HEARTBEAT || '30 sec', offline_timeout: env.GUARD_OFFLINE_TIMEOUT || '90 sec',
      auto_close: env.GUARD_AUTO_CLOSE === 'true' ? 'Enabled' : 'Disabled' },
    notifications: { desktop_alerts: 'Disabled', sound_alerts: 'Disabled', push_notifications: 'Unknown' },
    configuration_semantics: 'Deprecated display keys; use operational-config. Timeline visibility does not delete history. Configuration is not delivery evidence.',
  };
}
function createOperationalConfigRouter({ requireAuth, requireAnyPermission, env = process.env, notificationHistory = null }) {
  const router = express.Router();
  router.get('/operational-config', requireAuth, requireAnyPermission(SETTINGS_READ_PERMISSIONS), (req, res) => {
    res.set('Cache-Control', 'private, no-store, max-age=0');
    res.set('Vary', 'Authorization');
    const companyId = Number(req.auth?.effective_company_id);
    if (!Number.isSafeInteger(companyId) || companyId <= 0) return res.status(403).json({ status: 'error', code: 'TENANT_CONTEXT_REQUIRED' });
    const config = operationalConfig(companyId, env);
    config.notification_history = notificationHistory?.read(currentNotificationValues(config)) || { status: 'unavailable', parameters: {} };
    return res.json(config);
  });
  return router;
}
module.exports = { operationalConfig, legacyConfig, createOperationalConfigRouter, SETTINGS_READ_PERMISSIONS };
