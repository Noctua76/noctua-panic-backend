const { readOnly, STALE_MS } = require("./guard-operational");
const { analyticsRoute, analyticsError } = require("./site-analytics-access");

async function loadSiteAnalyticsPatrols(pool, companyId, siteId, days) {
  const data = await readOnly(pool, async client => {
      const siteResult = await client.query(`
          SELECT s.id, s.name,
              COALESCE(
                  NULLIF(c.timezone, ''),
                  'Europe/Athens'
              ) AS timezone
          FROM sites s
          JOIN companies c ON c.id = s.company_id
          WHERE s.company_id = $1
            AND s.id = $2
            AND s.status = 'active'
      `, [companyId, siteId]);

      const site = siteResult.rows[0];

      if (!site) return null;

      const runtime = await client.query(`
          SELECT activated_at,
                 last_success_at,
                 last_failure_at,
                 work_backlog,
                 clock_timestamp() AS checked_now
          FROM guard_operational_runtime
          WHERE singleton = true
      `);

      const result = await client.query(`
          WITH candidates AS MATERIALIZED (
              SELECT o.*
              FROM guard_operational_occurrences o
              WHERE o.company_id = $1
                AND o.site_id = $2
                AND o.scheduled_at >= (
                    (
                        (NOW() AT TIME ZONE $4)::date
                        - ($3::int - 1)
                    )::timestamp AT TIME ZONE $4
                )
                AND o.scheduled_at <= NOW()
                AND o.schedule_type IN (
                    'recurring', 'manual', 'random'
                )
              ORDER BY o.scheduled_at, o.id
              LIMIT 5001
          )
          SELECT
              o.schedule_type,
              CASE
                  WHEN o.owner_count IS DISTINCT FROM 1
                    OR o.coverage_limited
                    OR o.last_assessed_at IS NULL
                    OR o.next_assessment_at IS NOT NULL
                    OR ob.last_evaluated_at IS NULL
                    OR ob.source_key IS NULL
                  OR (ob.next_evaluation_at IS NOT NULL AND (ob.missed_at <= NOW() OR correction.corrected_value IS NOT NULL OR logs.total > 0))
                  OR NOT EXISTS (
                    SELECT 1 FROM companies co
                    JOIN sites si ON si.company_id=co.id AND si.id=o.site_id
                    LEFT JOIN patrol_schedules ps ON ps.id=o.schedule_id
                    LEFT JOIN random_patrol_occurrences rpo ON rpo.id=o.random_occurrence_id
                    LEFT JOIN random_patrol_days rpd ON rpd.id=rpo.random_patrol_day_id
                    LEFT JOIN patrol_points pp ON pp.id=CASE WHEN o.schedule_type='random' THEN rpd.patrol_point_id ELSE ps.patrol_point_id END
                    WHERE co.id=o.company_id
                      AND pp.active IS TRUE AND COALESCE(ps.active,true)
                      AND is_company_operational_at(o.company_id,o.local_at,o.timezone)
                      AND (CASE WHEN o.schedule_type='random' THEN
                        rpo.company_id=o.company_id AND rpo.site_id=o.site_id
                        AND rpd.company_id=o.company_id AND rpd.site_id=o.site_id
                        AND o.timezone=co.timezone AND COALESCE(rpd.timezone,'Europe/Athens')=co.timezone
                      ELSE ps.id IS NOT NULL AND ps.site_id=o.site_id AND ps.schedule_type=o.schedule_type END)
                  )
                  OR NOT EXISTS (
                    SELECT 1 FROM (
                      SELECT gs.id, gs.guard_id FROM guard_sessions gs
                      JOIN guards g ON g.id=gs.guard_id AND g.access_mode='standard'
                      JOIN sites owned ON owned.id=g.site_id AND owned.company_id=o.company_id
                      WHERE gs.site_id=o.site_id AND gs.scheduled_shift_start IS NOT NULL
                        AND gs.scheduled_shift_end>gs.scheduled_shift_start
                        AND tsrange(gs.scheduled_shift_start,GREATEST(gs.scheduled_shift_start,gs.scheduled_shift_end),'[)') @> o.local_at
                      LIMIT 2
                    ) candidates_owner
                    HAVING COUNT(*)=1 AND BOOL_AND(id=ob.session_id AND guard_id=ob.guard_id)
                  )
                    OR NOT guard_ops_owner_valid(
                        o.company_id,
                        ob.guard_id,
                        o.site_id,
                        ob.session_id,
                        'patrol',
                        NULL
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM guard_operational_source_events moved
                        WHERE moved.source_type = 'site'
                          AND moved.payload->>'id' = o.site_id::text
                          AND moved.captured_at >= o.scheduled_at
                    )
                  THEN 'unknown'

                  WHEN correction.corrected_value = 'MISSED'
                  THEN 'missed'

                  WHEN correction.corrected_value = 'COMPLETED'
                  THEN 'completed'

                  WHEN correction.corrected_value = 'COMPLETED_LATE'
                  THEN 'completed_late'

                  WHEN logs.total > 1
                  THEN 'unknown'

                  WHEN logs.total = 1
                    AND logs.valid_owner
                    AND logs.late
                  THEN 'completed_late'

                  WHEN logs.total = 1
                    AND logs.valid_owner
                    AND logs.completed
                  THEN 'completed'

                  WHEN logs.total > 0
                  THEN 'unknown'

                  WHEN ob.missed_at <= NOW()
                    AND ob.next_evaluation_at IS NULL
                    AND EXISTS (
                        SELECT 1
                        FROM guard_operational_history h
                        WHERE h.company_id = o.company_id
                          AND h.site_id = o.site_id
                          AND h.source_type = 'patrol'
                          AND h.source_key = o.source_key
                          AND h.guard_id = ob.guard_id
                          AND h.session_id = ob.session_id
                          AND h.reason_code = 'PATROL_MISSED'
                          AND h.ended_at IS NULL
                    )
                  THEN 'missed'

                  WHEN ob.missed_at > NOW()
                  THEN 'pending'

                  ELSE 'unknown'
              END AS outcome,
              CASE
                WHEN o.owner_count IS DISTINCT FROM 1 THEN 'owner_not_unique'
                WHEN o.coverage_limited THEN 'limited_evidence'
                WHEN o.last_assessed_at IS NULL OR o.next_assessment_at IS NOT NULL THEN 'assessment_incomplete'
                WHEN ob.last_evaluated_at IS NULL OR ob.source_key IS NULL THEN 'observation_missing'
                WHEN logs.total > 1 THEN 'multiple_logs'
                ELSE 'eligibility_or_outcome_unverified'
              END AS unknown_reason
          FROM candidates o

          LEFT JOIN guard_operational_patrol_observations ob
            ON ob.company_id = o.company_id
           AND ob.site_id = o.site_id
           AND ob.source_key = o.source_key

          LEFT JOIN LATERAL (
              SELECT
                  COUNT(*)::int AS total,
                  MIN(pl.id) AS log_id,
                  BOOL_AND(
                      pl.guard_id = ob.guard_id
                      AND pl.session_id = ob.session_id
                  ) AS valid_owner,
                  BOOL_AND(
                      pl.completion_status = 'completed_late'
                  ) AS late,
                  BOOL_AND(
                      pl.completion_status = 'completed'
                  ) AS completed
              FROM patrol_logs pl
              WHERE pl.site_id = o.site_id
                AND (
                    (
                        o.random_occurrence_id IS NOT NULL
                        AND pl.random_occurrence_id =
                            o.random_occurrence_id
                    )
                    OR (
                        o.random_occurrence_id IS NULL
                        AND pl.random_occurrence_id IS NULL
                        AND pl.schedule_id = o.schedule_id
                        AND COALESCE(
                            pl.schedule_type, 'recurring'
                        ) = o.schedule_type
                        AND pl.scheduled_at = o.local_at
                    )
                )
          ) logs ON TRUE

          LEFT JOIN LATERAL (
              SELECT pc.corrected_value
              FROM patrol_corrections pc
              WHERE pc.company_id = o.company_id
                AND pc.site_id = o.site_id
                AND pc.field_name = 'outcome'
                AND (
                    pc.occurrence_key = o.correction_key
                    OR (
                        logs.total = 1
                        AND logs.valid_owner
                        AND pc.occurrence_key =
                            'patrol-log-' || logs.log_id::text
                    )
                )
              ORDER BY pc.corrected_at DESC, pc.id DESC
              LIMIT 1
          ) correction ON TRUE
      `, [companyId, siteId, days, site.timezone]);

      return {
          site,
          runtime: runtime.rows[0],
          rows: result.rows
      };
  }, true);

  if (!data) {
      throw analyticsError(404, "SITE_NOT_FOUND");
  }

  if (data.rows.length > 5000) {
      throw analyticsError(413, "ANALYTICS_RANGE_TOO_LARGE");
  }

  const runtime = data.runtime;

  const fresh = Boolean(
      runtime &&
      !runtime.work_backlog &&
      runtime.last_success_at &&
      new Date(runtime.checked_now) -
          new Date(runtime.last_success_at) <= STALE_MS &&
      (
          !runtime.last_failure_at ||
          new Date(runtime.last_failure_at) <=
          new Date(runtime.last_success_at)
      )
  );

  const emptyGroup = () => ({
      total: 0,
      completed: 0,
      completed_late: 0,
      missed: 0,
      pending: 0,
      unknown: 0,
      unknown_reasons: {}
  });

  const groups = {
      recurring: emptyGroup(),
      manual: emptyGroup(),
      random: emptyGroup()
  };

  for (const row of data.rows) {
      const group = groups[row.schedule_type];

      if (!group) continue;

      group.total++;

      const outcome = fresh ? row.outcome : "unknown";

      if (["completed","completed_late","missed","pending","unknown"].includes(outcome)) {
          group[outcome]++;
      } else {
          group.unknown++;
      }
      if(!["completed","completed_late","missed","pending"].includes(outcome)){
          const reason=!fresh?"assessment_not_current":row.unknown_reason||"eligibility_or_outcome_unverified";
          group.unknown_reasons[reason]=(group.unknown_reasons[reason]||0)+1;
      }
  }

  for (const group of Object.values(groups)) {
      const finished =
          group.completed +
          group.completed_late +
          group.missed;

      group.known_final_outcomes = finished;

      group.completion_percent = finished > 0
          ? Math.round(
              (group.completed + group.completed_late)
              / finished * 1000
          ) / 10
          : null;

      group.on_time_percent = finished > 0
          ? Math.round(
              group.completed / finished * 1000
          ) / 10
          : null;
  }

  return {
      status: "ok",
      site_id: data.site.id,
      site_name: data.site.name,
      timezone: data.site.timezone,
      days,
      data_status: fresh ? "fresh" : "unknown",
      history_available_from: runtime?.activated_at ?? null,
      metric_basis: "recorded_patrol_occurrences",
      completeness: "not_guaranteed",
      patrols: groups,
      updated_at: new Date().toISOString()
  };
}

function registerSiteAnalyticsPatrolRoutes({app, pool, requireAuth}) {
  app.get("/analytics/sites/:siteId/patrols", requireAuth, analyticsRoute(pool, loadSiteAnalyticsPatrols, false));
}

module.exports = { registerSiteAnalyticsPatrolRoutes, loadSiteAnalyticsPatrols };
