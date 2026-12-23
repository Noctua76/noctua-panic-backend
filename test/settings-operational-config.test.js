const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const express = require('express');
const { operationalConfig, legacyConfig, createOperationalConfigRouter } = require('../settings/operational-config');
const { INCIDENT_RULES, AI_MODEL } = require('../operational-rules');
const { INCIDENT_RESOLVED_RECENT_HOURS } = require('../incident-timeline');
const { PATROL_TIMING } = require('../patrol/lifecycle');
const { createDashboardRbac, routePermission } = require('../auth/dashboard-rbac');

test('configuration uses fixed execution sources, ignores misleading env flags and never exposes secrets', () => {
  const data = operationalConfig(7, { OPENAI_API_KEY: 'SYNTHETIC-DO-NOT-EXPOSE', AI_INTAKE_ENABLED: 'false', TIMELINE_RESET: '99 hours', DEFAULT_PRIORITY: 'Low', DESKTOP_ALERTS_ENABLED: 'true', SOUND_ALERTS_ENABLED: 'true' });
  assert.equal(data.incident_rules.activeToInProgressMinutes, 2);
  assert.equal(data.incident_rules.resolvedTimelineVisibilityHours, INCIDENT_RESOLVED_RECENT_HOURS);
  assert.equal(INCIDENT_RESOLVED_RECENT_HOURS, 2);
  assert.equal(data.incident_rules.defaultPanicPriority, 'High');
  assert.equal(data.notifications.dashboard.desktop.implemented, false);
  assert.equal(data.notifications.dashboard.sound.implemented, false);
  assert.equal(data.notifications.dashboard.in_app.enabled, null);
  assert.equal(data.notifications.guard.patrol_reminders.reminder_minutes_before, PATROL_TIMING.revealMinutesBefore);
  assert.equal(data.notifications.guard.patrol_reminders.scan_open_minutes_before, PATROL_TIMING.scanOpenMinutesBefore);
  assert.equal(data.ai.api_configured, true);
  assert.equal(data.ai.model, AI_MODEL);
  assert.equal(data.ai.intake, 'limited');
  assert.equal(data.ai.auto_summary, 'not_integrated');
  assert.equal(data.ai.operational_status, 'unknown');
  assert.equal(data.ai.enabled, null);
  assert.ok(!JSON.stringify(data).includes('SYNTHETIC-DO-NOT-EXPOSE'));
  assert.equal(operationalConfig(7, {}).ai.api_configured, false);
  assert.ok(Object.isFrozen(INCIDENT_RULES));
});
test('legacy configuration preserves response keys with accurate protected values', () => {
  const data = legacyConfig({ TIMELINE_RESET: '1 hour', DEFAULT_PRIORITY: 'Low', AI_INTAKE_ENABLED: 'true', PUSH_NOTIFICATIONS_ENABLED: 'true' });
  assert.equal(data.incident_rules.timeline_reset, '2 hours');
  assert.equal(data.incident_rules.default_priority, 'High');
  assert.equal(data.incident_rules.ai_intake, 'Limited');
  assert.deepEqual(data.notifications, { desktop_alerts: 'Disabled', sound_alerts: 'Disabled', push_notifications: 'Unknown' });
  assert.equal(data.guard_sessions.heartbeat, '30 sec');
});
test('execution literals remain exactly equivalent, AI disclosure and automatic transition execution sources', () => {
  const s = fs.readFileSync('server.js','utf8');
  assert.match(s,/model: AI_MODEL/);
  assert.match(s,/INTERVAL '\$\{INCIDENT_RULES.activeToInProgressMinutes\} minutes'/);
  assert.match(s,/'\$\{INCIDENT_RULES.defaultPanicPriority\}'/);
  assert.equal(`${INCIDENT_RULES.activeToInProgressMinutes} minutes`, '2 minutes');
  assert.equal(AI_MODEL, 'gpt-4.1-mini');
  assert.match(s,/if \(message !== permittedEvent\) return res.status\(422\)/);
  assert.match(s,/processIncidentLog\(permittedEvent\)/);
  const advance = fs.readFileSync('operations/incident-transitions.js','utf8');
  assert.match(advance,/i.auto_reset_time <= statement_timestamp\(\)/);
  assert.match(s,/guardOperationalService.start\(\)/);
  assert.match(s,/app.get\("\/settings\/config", requireAuth,/);
});
test('authenticated read-only router enforces RBAC, effective tenant scope, cache policy and unsupported mutations', async () => {
  const rbac = createDashboardRbac({pool:{query(){throw Error('No database work is permitted in this contract');}}});
  const identities={reader:{effective_company_id:7,permissions:['users.view']},other:{effective_company_id:8,permissions:['sites.view']},denied:{effective_company_id:7,permissions:[]},missing:{permissions:['users.view']},owner:{effective_company_id:9,is_system_owner:true,permissions:[],tenant_context_active:true,tenant_context_can_mutate:false}};
  let metadataReads = 0;
  const app=express();app.use('/settings',createOperationalConfigRouter({notificationHistory:{read(){metadataReads++;return {status:'unavailable',parameters:{}};}},requireAuth:(req,res,next)=>{req.auth=identities[req.headers.authorization];return req.auth?next():res.sendStatus(401);},requireAnyPermission:rbac.requireAnyPermission,env:{}}));
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  try{
    const url=`http://127.0.0.1:${server.address().port}/settings/operational-config?company_id=999`;
    assert.equal((await fetch(url)).status,401);
    assert.equal((await fetch(url,{headers:{Authorization:'denied'}})).status,403);
    assert.equal((await fetch(url,{headers:{Authorization:'missing'}})).status,403);
    assert.equal(metadataReads,0,'Unauthorized requests cannot start metadata retrieval');
    for(const [token,company]of [['reader',7],['other',8],['owner',9]]){
      const response=await fetch(url,{headers:{Authorization:token,'X-Company-Id':'999'}});assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/private, no-store/);assert.match(response.headers.get('vary'),/Authorization/);assert.equal((await response.json()).company_id,company);
    }
    assert.equal(metadataReads,3);
    assert.equal((await fetch(url,{method:'POST',headers:{Authorization:'reader'}})).status,404);
    assert.ok(routePermission('GET','/settings/operational-config').includes('users.view'));
    assert.equal(routePermission('GET','/settings/config'),'dashboard.view');
  }finally{await new Promise(r=>server.close(r));}
});
