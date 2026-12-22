const {readOnly} = require('./guard-operational');

const PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const OPEN_STATUSES = ['active', 'in_progress'];
const incidentError = (status, code) => Object.assign(new Error(code), {status, code});

function integer(value, minimum, maximum = 2147483647) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value)) || Number(value) < minimum || Number(value) > maximum) {
    throw incidentError(400, 'INVALID_INCIDENT_QUERY');
  }
  return Number(value);
}

function parseIncidentPage(query, history = false) {
  const view = history ? 'resolved' : (query.workspace ?? 'open');
  if (view !== 'open' && !(history ? view === 'resolved' : OPEN_STATUSES.includes(view))) {
    throw incidentError(400, 'INVALID_INCIDENT_QUERY');
  }
  const search = query.search ?? '';
  if (typeof search !== 'string' || search.length > 120 || search.includes('\0')) {
    throw incidentError(400, 'INVALID_INCIDENT_QUERY');
  }
  const date = query.date ?? null;
  if (date !== null) {
    if (!history || typeof date !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date) ||
        Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
      throw incidentError(400, 'INVALID_INCIDENT_QUERY');
    }
  }
  return {
    view, search: search.trim(), date,
    site: query.site_id === undefined ? null : integer(query.site_id, 1),
    limit: query.limit === undefined ? PAGE_SIZE : integer(query.limit, 1, MAX_PAGE_SIZE),
    offset: query.offset === undefined ? 0 : integer(query.offset, 0),
    focus: query.focused_incident_id === undefined
      ? null : String(integer(query.focused_incident_id, 1, Number.MAX_SAFE_INTEGER)),
  };
}

function effectiveCompany(value) {
  if (!['number', 'string'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value)) ||
      !Number.isSafeInteger(Number(value)) || Number(value) > 2147483647) {
    throw incidentError(403, 'INCIDENT_SCOPE_REQUIRED');
  }
  return Number(value);
}

// Legacy incidents without a stored company retain the ownership of their site.
// The recorded guard is optional and its identity is only disclosed within the same tenant.
const eligibleIncident = 's.company_id = $1 AND (i.company_id = s.company_id OR i.company_id IS NULL)';
const siteOwnership = 'JOIN sites s ON s.id = i.site_id';
const recordedGuard = `LEFT JOIN guards g ON g.id = i.guard_ref AND EXISTS (
  SELECT 1 FROM sites assignment WHERE assignment.id = g.site_id AND assignment.company_id = s.company_id
)`;
const guardName = "COALESCE(NULLIF(g.full_name, ''), NULLIF(g.username, ''))";
const sharedFields = `
  i.id::text AS id, i.incident_ref AS reference, i.status, i.priority,
  s.id AS site_id, s.name AS site_name, s.location AS site_location,
  ${guardName} AS guard_name,
  i.trigger_time AT TIME ZONE current_setting('TimeZone') AS triggered_at,
  i.resolved_time AT TIME ZONE current_setting('TimeZone') AS resolved_at,
  i.incident_latitude AS latitude, i.incident_longitude AS longitude,
  i.incident_accuracy AS accuracy, i.incident_battery_level AS battery,
  i.incident_address AS address,
  i.incident_location_timestamp AT TIME ZONE current_setting('TimeZone') AS location_at,
  i.ai_summary, i.needs_support
`;
// A terminal result replaces earlier stages of the same call. Keep distinct
// outcomes for different calls, without returning provider IDs or recipients.
const evidenceJoin = `LEFT JOIN LATERAL (
  WITH incident_events AS MATERIALIZED (
    SELECT e.id, e.event_type, e.status, e.provider_call_uuid, e.created_at,
      e.sms_sent, e.sms_failed, e.sms_submitted, e.voice_submitted, e.voice_failed
    FROM alert_events e
    WHERE e.incident_id = i.id AND (e.company_id = s.company_id OR
      (e.company_id IS NULL AND (e.site_id IS NULL OR e.site_id = s.id)))
  ), voice_events AS (
    SELECT id, created_at, NULLIF(provider_call_uuid, '') AS call_uuid,
      CASE event_type
        WHEN 'VOICE_CALL_SUBMITTED' THEN 'submitted'
        WHEN 'VOICE_CALL_FAILED' THEN 'failed'
        ELSE lower(btrim(status))
      END AS outcome
    FROM incident_events
    WHERE event_type IN ('VOICE_CALL_SUBMITTED', 'VOICE_CALL_FAILED', 'VOICE_WEBHOOK')
  ), ranked_voice_events AS (
    SELECT *, CASE
      WHEN outcome IN ('completed', 'unanswered', 'busy', 'failed', 'rejected', 'cancelled',
        'timeout', 'expired', 'undeliverable') THEN 5
      WHEN outcome = 'answered' THEN 4 WHEN outcome = 'ringing' THEN 3
      WHEN outcome = 'started' THEN 2 WHEN outcome = 'submitted' THEN 1
      ELSE 0 END AS precedence
    FROM voice_events
  ), call_outcomes AS (
    SELECT DISTINCT ON (call_uuid, CASE WHEN call_uuid IS NULL THEN id END) outcome, precedence
    FROM ranked_voice_events
    WHERE precedence > 0
    ORDER BY call_uuid, CASE WHEN call_uuid IS NULL THEN id END,
      precedence DESC, created_at DESC NULLS LAST, id DESC
  ), voice_outcomes AS (
    SELECT string_agg(initcap(outcome), ' · ' ORDER BY precedence DESC, (outcome = 'completed') DESC, outcome) AS label
    FROM (SELECT DISTINCT outcome, precedence FROM call_outcomes) outcomes
  )
  SELECT bool_or(sms_sent > 0) AS sms_sent, bool_or(sms_failed > 0) AS sms_failed,
    bool_or(sms_submitted > 0) AS sms_submitted,
    COALESCE((SELECT label FROM voice_outcomes),
      CASE WHEN bool_or(voice_submitted > 0) AND bool_or(voice_failed > 0) THEN 'Submitted · Failed'
        WHEN bool_or(voice_submitted > 0) THEN 'Submitted'
        WHEN bool_or(voice_failed > 0) THEN 'Failed' END) AS voice
  FROM incident_events
) channels ON true`;
const resolutionJoin = `LEFT JOIN LATERAL (
  SELECT supervisor_name, supervisor_notified, supervisor_notes, guard_contacted, guard_contacted_name, guard_notes,
    residence_contacted, residence_contacted_name, residence_notes, admin_notes, approved_by,
    approved_at AT TIME ZONE current_setting('TimeZone') AS approved_at
  FROM incident_resolution_actions
  WHERE incident_id = i.id
  ORDER BY approved_at DESC NULLS LAST, id DESC LIMIT 1
) actions ON i.status = 'resolved'`;
const channels = `
  CASE WHEN channels.sms_sent AND channels.sms_failed THEN 'Partially sent'
    WHEN channels.sms_sent THEN 'Sent' WHEN channels.sms_failed THEN 'Failed'
    WHEN channels.sms_submitted THEN 'Submitted' END AS sms,
  channels.voice`;

const matchesQuery = `($2::int IS NULL OR s.id = $2) AND (
  $3 = '' OR strpos(lower(COALESCE(i.incident_ref, '#' || i.id)), lower($3)) > 0
  OR strpos(lower(s.name), lower($3)) > 0
  OR strpos(lower(COALESCE(${guardName}, '')), lower($3)) > 0
)`;
const openOrder = `CASE status WHEN 'active' THEN 0 ELSE 1 END,
  CASE lower(btrim(priority)) WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
    WHEN 'normal' THEN 3 WHEN 'low' THEN 4 ELSE 5 END,
  triggered_at DESC NULLS LAST, id::bigint DESC`;
const historyOrder = 'resolved_at DESC NULLS LAST, id::bigint DESC';
const siteList = archived => `COALESCE((SELECT jsonb_agg(jsonb_build_object(
  'id', id, 'name', name, 'location', location, 'status', status) ORDER BY lower(name), id)
  FROM sites WHERE company_id = $1 ${archived ? '' : "AND status <> 'archived'"}), '[]'::jsonb)`;

async function readOpenWorkspace(pool, companyId, options) {
  const company = effectiveCompany(companyId);
  const {rows: [workspace]} = await pool.query(`
    WITH eligible AS MATERIALIZED (
      SELECT i.id, i.status, i.priority, i.trigger_time AT TIME ZONE current_setting('TimeZone') AS triggered_at,
        i.site_id, (${matchesQuery}) AS matches
      FROM incidents i ${siteOwnership} ${recordedGuard}
      WHERE ${eligibleIncident} AND s.status <> 'archived' AND i.status IN ('active', 'in_progress')
    ), filtered AS MATERIALIZED (
      SELECT * FROM eligible WHERE matches AND ($4 = 'open' OR status = $4)
    ), tally AS (SELECT count(*)::int AS total FROM filtered),
    page AS (
      SELECT id FROM filtered ORDER BY ${openOrder.replace('id::bigint', 'id')}
      LIMIT $5 OFFSET $6
    ), enriched AS (
      SELECT ${sharedFields}, ${channels}
      FROM page JOIN incidents i USING (id) ${siteOwnership} ${recordedGuard} ${evidenceJoin}
    )
    SELECT total, COALESCE((SELECT jsonb_agg(enriched ORDER BY ${openOrder}) FROM enriched), '[]') AS items,
      (SELECT jsonb_build_object('active', count(*) FILTER (WHERE status = 'active'),
        'in_progress', count(*) FILTER (WHERE status = 'in_progress')) FROM eligible) AS counts,
      COALESCE((SELECT jsonb_object_agg(site_id, count) FROM
        (SELECT site_id, count(*) FROM eligible GROUP BY site_id) site_counts), '{}') AS site_counts,
      ${siteList(false)} AS sites,
      (SELECT COALESCE(NULLIF(timezone, ''), 'Europe/Athens') FROM companies WHERE id = $1) AS timezone,
      statement_timestamp() AS confirmed_at
    FROM tally`, [company, options.site, options.search, options.view, options.limit, options.offset]);
  return pageResult(workspace, options);
}

async function readIncidentHistory(pool, companyId, options) {
  const company = effectiveCompany(companyId);
  const {rows: [history]} = await pool.query(`
    WITH context AS (
      SELECT COALESCE(NULLIF(timezone, ''), 'Europe/Athens') AS timezone FROM companies WHERE id = $1
    ), filtered AS MATERIALIZED (
      SELECT i.id, i.resolved_time AT TIME ZONE current_setting('TimeZone') AS resolved_at
      FROM incidents i ${siteOwnership} ${recordedGuard} CROSS JOIN context
      WHERE ${eligibleIncident} AND i.status = 'resolved' AND ${matchesQuery}
        AND ($4::date IS NULL OR (
          i.resolved_time >= (($4::date::timestamp AT TIME ZONE context.timezone) AT TIME ZONE current_setting('TimeZone'))
          AND i.resolved_time < ((($4::date + 1)::timestamp AT TIME ZONE context.timezone) AT TIME ZONE current_setting('TimeZone'))
        ))
    ), page AS (SELECT id FROM filtered ORDER BY ${historyOrder.replace('id::bigint', 'id')} LIMIT $5 OFFSET $6),
    enriched AS (
      SELECT ${sharedFields}
      FROM page JOIN incidents i USING (id) ${siteOwnership} ${recordedGuard}
    )
    SELECT (SELECT count(*)::int FROM filtered) AS total,
      COALESCE((SELECT jsonb_agg(enriched ORDER BY ${historyOrder}) FROM enriched), '[]') AS items,
      ${siteList(true)} AS sites, (SELECT timezone FROM context) AS timezone`,
  [company, options.site, options.search, options.date, options.limit, options.offset]);
  return pageResult(history, options);
}

function pageResult(row, options) {
  if (!row?.timezone) throw incidentError(403, 'INCIDENT_SCOPE_REQUIRED');
  return {...row, offset: options.offset, limit: options.limit,
    next: options.offset + options.limit < row.total ? options.offset + options.limit : null,
    previous: options.offset > 0 ? Math.max(0, options.offset - options.limit) : null};
}

async function readIncidentDetail(pool, companyId, id) {
  const company = effectiveCompany(companyId);
  const incidentId = integer(String(id), 1, Number.MAX_SAFE_INTEGER);
  const {rows: [incident]} = await pool.query(`
    SELECT ${sharedFields}, ${channels}, to_jsonb(actions) AS resolution
    FROM incidents i ${siteOwnership} ${recordedGuard} ${evidenceJoin} ${resolutionJoin}
    WHERE ${eligibleIncident} AND i.id = $2
      AND (i.status = 'resolved' OR (s.status <> 'archived' AND i.status IN ('active', 'in_progress')))`,
  [company, incidentId]);
  return incident ?? null;
}

function readIncidentSnapshot(pool, companyId, options) {
  const company = effectiveCompany(companyId);
  return readOnly(pool, async client => {
    const history = options.view === 'resolved';
    const page = await (history ? readIncidentHistory : readOpenWorkspace)(client, company, options);
    const focus = options.focus ? await readIncidentDetail(client, company, options.focus) : null;
    return {...page, focus: history && focus?.status !== 'resolved' ? null : focus};
  }, true);
}

module.exports = { effectiveCompany, parseIncidentPage, readOpenWorkspace, readIncidentHistory, readIncidentDetail, readIncidentSnapshot };
