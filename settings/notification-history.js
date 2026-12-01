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
// The repository checkpoint is the durable source. This atomic disk mirror only
// accelerates process restarts; it is not claimed to survive container replacement.
function createNotificationHistory({ fetchImpl = fetch, now = Date.now, ttlMs = 3600000, deadlineMs = 8000,
  cachePath = require('node:path').join(require('node:os').tmpdir(), 'aegis-notification-history-v2.json') } = {}) {
  const fs = require('node:fs');
  const { emptyCheckpoint, validateCheckpoint, extendsCheckpoint } = require('../release/notification-checkpoint.cjs');
  let checkpoints = Object.fromEntries(SOURCES.map(source => [source.repo, emptyCheckpoint(source)]));
  // Docker's release build freezes the latest durable repository checkpoint.
  // Initial source-only/test checkouts legitimately have no generated bundle.
  try {
    const bundled = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, '../release/notification-history-bundle.json'), 'utf8'));
    for (const source of SOURCES) if (bundled[source.repo]) checkpoints[source.repo] = validateCheckpoint(bundled[source.repo], source);
  } catch { /* Accepted historical baseline remains available. */ }
  let verification = { status: 'pending', checked_at: null, reason: null };
  let expires = 0, pending = null;
  try {
    if (cachePath && fs.statSync(cachePath).size <= 16000000) {
      const stored = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      for (const source of SOURCES) if (stored[source.repo]) {
        const candidate = validateCheckpoint(stored[source.repo], source);
        if (extendsCheckpoint(candidate, checkpoints[source.repo])) checkpoints[source.repo] = candidate;
      }
    }
  } catch { /* Missing/corrupt local mirror never removes the bundled accepted history. */ }
  function persist() {
    if (!cachePath) return;
    const temp = `${cachePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(checkpoints)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, cachePath);
    } catch { verification.local_mirror = 'unavailable'; }
    finally { try { fs.unlinkSync(temp); } catch { /* No partial mirror retained. */ } }
  }
  async function refresh() {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), deadlineMs);
    const reasons = [];
    try {
      for (const source of SOURCES) {
        let loaded = false;
        // raw.githubusercontent.com is independent of REST API quotas/outages.
        for (const url of [
          `https://raw.githubusercontent.com/${source.repo}/meta/notification-history/checkpoint.json`,
          `https://api.github.com/repos/${source.repo}/contents/checkpoint.json?ref=meta%2Fnotification-history`,
        ]) {
          try {
            const response = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: controller.signal,
              headers: { Accept: 'application/vnd.github.raw+json', 'User-Agent': 'Aegis-Link-Notification-History' } });
            if (!response.ok) throw Error('CHECKPOINT_UNAVAILABLE');
            const body = await response.text();
            if (body.length > 8000000) throw Error('CHECKPOINT_TOO_LARGE');
            const next = validateCheckpoint(JSON.parse(body), source);
            if (!extendsCheckpoint(next, checkpoints[source.repo])) throw Error('CHECKPOINT_REGRESSION');
            checkpoints[source.repo] = next; loaded = true; break;
          } catch (error) {
            if (controller.signal.aborted) break;
            if (['CHECKPOINT_REGRESSION','INVALID_CHECKPOINT','CHECKPOINT_TOO_LARGE'].includes(error.message)) reasons.push(error.message);
          }
        }
        if (!loaded) reasons.push(controller.signal.aborted ? 'DEADLINE_EXCEEDED' : 'CHECKPOINT_UNAVAILABLE');
      }
      verification = { status: reasons.length ? 'unavailable' : 'current', checked_at: new Date(now()).toISOString(),
        reason: reasons[0] || null };
      persist();
    } finally { clearTimeout(timer); expires = now() + ttlMs; pending = null; }
  }
  return {
    read(current) {
      if (now() >= expires && !pending) pending = refresh();
      const parameters = {};
      for (const source of SOURCES) Object.assign(parameters, deriveHistory(source, checkpoints[source.repo].receipts));
      const result = { status: 'available', observed_at: verification.checked_at,
        verification: { ...verification, status: pending ? 'pending' : verification.status, checkpoints: Object.fromEntries(SOURCES.map(source => [source.repo, { digest: checkpoints[source.repo].digest, reconciliation: checkpoints[source.repo].reconciliation }])) }, parameters: {} };
      for (const [id, value] of Object.entries(current)) {
        const entry = parameters[id];
        result.parameters[id] = entry && entry.current.value === value &&
          (!require('./notification-parameters.json').parameters[id] || entry.current.behavior_revision === require('./notification-parameters.json').parameters[id].behavior_revision)
          ? entry : unknown(entry ? 'runtime_value_mismatch' : 'metadata_unavailable');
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
