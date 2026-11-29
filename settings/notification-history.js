// Read-only projection of existing GitHub production deployment records.
// No database, provider dispatch, identity attribution, mutation or executable source evaluation.
const crypto = require('node:crypto');
const historicalTiming = require('./notification-history-baseline.json');
const backendParameters = {
  'guard.patrol_reminders': { value: true, behavior_revision: 'backend-patrol-push-v1' },
  'guard.patrol_reminder_minutes': { value: 15, behavior_revision: 'minutes-before-schedule' },
  'guard.patrol_scan_open_minutes': { value: 5, behavior_revision: 'minutes-before-schedule' },
};
const dashboardParameters = {
  'dashboard.in_app_alerts': { value: true, behavior_revision: 'authenticated-polling-v1' },
  'dashboard.desktop_notifications': { value: false, behavior_revision: 'not-implemented' },
  'dashboard.sound_alerts': { value: false, behavior_revision: 'not-implemented' },
};
const SOURCES = Object.freeze([
  { repo: 'Noctua76/noctua-panic-backend', environment: 'surprising-possibility / production', botId: 68434857,
    seedAt: '2026-11-29T21:33:18Z', seedId: 8151757035, seedSha: 'bfa3b43759afc3baf9dd4cfb0a7cd9340fdb7828', path: 'settings/notification-parameters.json', seed: backendParameters },
  { repo: 'Noctua76/aegis-link-dashboard', environment: 'github-pages', botId: 41898282,
    seedAt: '2026-11-29T21:50:21Z', seedId: 8151963720, seedSha: '06bf370323e3309d644cf2b87ee3c8c264b63970', path: 'src/config/notification-parameters.json', seed: dashboardParameters },
]);
const equal = (a, b) => a?.value === b?.value && a?.behavior_revision === b?.behavior_revision;
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
function validateSnapshot(data, ids) {
  if (data?.version !== 1 || !data.parameters || Object.keys(data.parameters).sort().join() !== [...ids].sort().join()) throw Error('INVALID_SNAPSHOT');
  for (const id of ids) {
    const p = data.parameters[id];
    const expectedType = id.endsWith('_minutes') ? 'number' : 'boolean';
    if (!p || typeof p.value !== expectedType || (expectedType === 'number' && (!Number.isInteger(p.value) || p.value < 0 || p.value > 1440)) || typeof p.behavior_revision !== 'string' || !/^[a-z0-9-]{1,80}$/.test(p.behavior_revision)) throw Error('INVALID_PARAMETER');
  }
  return Object.fromEntries(ids.map(id => [id, { value: data.parameters[id].value, behavior_revision: data.parameters[id].behavior_revision }]));
}
function unknown(reason = 'metadata_unavailable') { return { status: reason, last_changed_at: null, changed_by: null, actor_type: 'unknown', actor_verified: false }; }
function deriveHistory(source, releases) {
  let state = validateSnapshot({ version: 1, parameters: source.seed }, Object.keys(source.seed));
  const parameters = Object.fromEntries(Object.keys(state).map(id => [id, { ...unknown('historical_activation_unknown'), current: state[id], source_repository: source.repo, commit_sha: source.seedSha, events: [] }]));
  if (source.repo === historicalTiming.source_repository) {
    for (const [id, value] of Object.entries(historicalTiming.parameters)) {
      if (!state[id] || state[id].value !== value) continue;
      const { parameters: _parameters, ...provenance } = historicalTiming;
      const event = { ...provenance, parameter_id: id, new_value: state[id] };
      event.event_id = crypto.createHash('sha256').update(JSON.stringify([source.repo, provenance.release_reference.status_id, id])).digest('hex');
      parameters[id] = { status: 'verified_change', ...event, current: state[id], events: [event] };
    }
  }
  const seen = new Set(); let previousTime = -Infinity;
  for (const release of [...releases].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id - b.id)) {
    if (!Number.isSafeInteger(release.id) || !date(release.at) || !sha(release.sha) || release.environment !== source.environment) throw Error('INVALID_RELEASE');
    if (seen.has(release.id)) continue;
    seen.add(release.id);
    if (Date.parse(release.at) < previousTime) throw Error('UNORDERED_RELEASE');
    previousTime = Date.parse(release.at);
    const next = validateSnapshot(release.snapshot, Object.keys(state));
    for (const id of Object.keys(state)) {
      if (equal(state[id], next[id])) continue;
      const publisherVerified = Number.isSafeInteger(release.status_actor_id) && release.status_actor_id > 0 && /^[a-zA-Z0-9][a-zA-Z0-9\[\]-]{0,80}$/.test(release.status_actor_login || '');
      const actorVerified = publisherVerified && release.status_actor_id === source.botId && release.status_actor_login === (source.botId === 68434857 ? 'railway-app[bot]' : 'github-actions[bot]');
      const event = { parameter_id: id, change_kind: state[id].value === next[id].value ? 'behavior_changed' : typeof next[id].value === 'boolean' ? (next[id].value ? 'implementation_added' : 'implementation_removed') : 'value_changed', previous_value: state[id], new_value: next[id], last_changed_at: release.at,
        time_basis: 'successful_deployment_observed_at', changed_by: actorVerified ? (source.botId === 68434857 ? 'Railway deployment automation' : 'GitHub Pages deployment automation') : null,
        status_publisher: publisherVerified ? { id: release.status_actor_id, login: release.status_actor_login, role: 'github_deployment_status_publisher' } : null,
        actor_type: actorVerified ? 'deployment_automation' : 'unknown', actor_verified: actorVerified,
        source_repository: source.repo, commit_sha: release.sha, release_reference: { deployment_id: release.deployment_id || release.id, status_id: release.id, environment: source.environment } };
      event.event_id = crypto.createHash('sha256').update(JSON.stringify([source.repo, release.id, id, state[id], next[id]])).digest('hex');
      parameters[id] = { status: 'verified_change', ...event, current: next[id], events: [...parameters[id].events, event] };
    }
    state = next;
  }
  return parameters;
}
function createNotificationHistory({ fetchImpl = fetch, now = Date.now, ttlMs = 3600000, deadlineMs = 8000 } = {}) {
  let cache = null, expires = 0, pending = null;
  async function refresh() {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), deadlineMs);
    async function get(repo, path) {
      const response = await fetchImpl(`https://api.github.com/repos/${repo}/${path}`, { method: 'GET', redirect: 'error', signal: controller.signal, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Aegis-Link-Notification-History' } });
      if (!response.ok) throw Error('METADATA_UNAVAILABLE');
      const text = await response.text();
      if (text.length > 1500000) throw Error('METADATA_TOO_LARGE');
      return JSON.parse(text);
    }
    try {
      const all = {};
      for (const source of SOURCES) {
        let found = false, deployments = [];
        for (let page = 1; page <= 3 && !found; page++) {
          const rows = await get(source.repo, `deployments?per_page=100&page=${page}`);
          if (!Array.isArray(rows)) throw Error('INVALID_DEPLOYMENTS');
          for (const row of rows) {
            if (row.environment !== source.environment) continue;
            if (row.id === source.seedId) { if (row.sha !== source.seedSha) throw Error('SEED_MISMATCH'); deployments.push(row); found = true; break; }
            deployments.push(row);
          }
          if (rows.length < 100) break;
        }
        if (!found || deployments.length > 50) throw Error('HISTORY_GAP');
        const releases = [], snapshots = new Map([[source.seedSha, { version: 1, parameters: source.seed }]]);
        for (const deployment of deployments) {
          if (!sha(deployment.sha) || !Number.isSafeInteger(deployment.id)) throw Error('INVALID_DEPLOYMENT');
          const statuses = await get(source.repo, `deployments/${deployment.id}/statuses?per_page=100`);
          if (!Array.isArray(statuses) || !statuses.length || statuses.length >= 100) throw Error('STATUS_UNAVAILABLE');
          const successes = statuses.filter(s => s.state === 'success' && Date.parse(s.created_at) > Date.parse(source.seedAt));
          if (!successes.length) continue;
          if (!snapshots.has(deployment.sha)) {
            const file = await get(source.repo, `contents/${source.path}?ref=${deployment.sha}`);
            if (file.encoding !== 'base64' || typeof file.content !== 'string' || file.content.length > 16000) throw Error('SNAPSHOT_UNAVAILABLE');
            snapshots.set(deployment.sha, JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')));
          }
          for (const success of successes) releases.push({ id: success.id, deployment_id: deployment.id, sha: deployment.sha, at: success.created_at, environment: deployment.environment, status_actor_id: success.creator?.id, status_actor_login: success.creator?.login, snapshot: snapshots.get(deployment.sha) });
        }
        Object.assign(all, deriveHistory(source, releases));
      }
      cache = { status: 'available', observed_at: new Date(now()).toISOString(), parameters: all };
    } catch (error) {
      const reasons = new Set(['METADATA_UNAVAILABLE','METADATA_TOO_LARGE','INVALID_DEPLOYMENTS','SEED_MISMATCH','HISTORY_GAP','INVALID_DEPLOYMENT','STATUS_UNAVAILABLE','SNAPSHOT_UNAVAILABLE','INVALID_SNAPSHOT','INVALID_PARAMETER','INVALID_RELEASE']);
      cache = { status: 'unavailable', reason: controller.signal.aborted ? 'DEADLINE_EXCEEDED' : reasons.has(error?.message) ? error.message : 'INVALID_METADATA', observed_at: new Date(now()).toISOString(), parameters: {} };
    }
    finally { clearTimeout(timer); expires = now() + ttlMs; pending = null; }
  }
  return {
    read(current) {
      if (now() >= expires && !pending) pending = refresh();
      const result = { status: cache && now() < expires ? cache.status : 'unavailable', observed_at: cache?.observed_at || null, reason: cache?.reason || null, parameters: {} };
      for (const [id, value] of Object.entries(current)) {
        const entry = result.status === 'available' ? cache.parameters[id] : null;
        // Never display another release's provenance next to this runtime's different value.
        result.parameters[id] = entry && entry.current.value === value && (!require('./notification-parameters.json').parameters[id] || entry.current.behavior_revision === require('./notification-parameters.json').parameters[id].behavior_revision) ? entry : unknown(entry ? 'runtime_value_mismatch' : 'metadata_unavailable');
      }
      return result;
    },
    async settle() { if (pending) await pending; },
  };
}
function currentNotificationValues(config) {
  return { 'dashboard.in_app_alerts': config.notifications.dashboard.in_app.implemented,
    'dashboard.desktop_notifications': config.notifications.dashboard.desktop.implemented,
    'dashboard.sound_alerts': config.notifications.dashboard.sound.implemented,
    'guard.patrol_reminders': config.notifications.guard.patrol_reminders.implemented,
    'guard.patrol_reminder_minutes': config.notifications.guard.patrol_reminders.reminder_minutes_before,
    'guard.patrol_scan_open_minutes': config.notifications.guard.patrol_reminders.scan_open_minutes_before };
}
module.exports = { SOURCES, deriveHistory, validateSnapshot, unknown, createNotificationHistory, currentNotificationValues };
