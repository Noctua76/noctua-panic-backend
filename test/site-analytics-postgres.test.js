const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");

const { loadSiteAnalyticsOverview } =
    require("../operations/site-analytics");

const loaders = {
    trend: require("../operations/site-analytics-trend")
        .loadSiteAnalyticsTrend,
    coverage: require("../operations/site-analytics-coverage")
        .loadSiteAnalyticsCoverage,
    punctuality: require("../operations/site-analytics-punctuality")
        .loadSiteAnalyticsPunctuality,
    patrols: require("../operations/site-analytics-patrols")
        .loadSiteAnalyticsPatrols,
    incidents: require("../operations/site-analytics-incidents")
        .loadSiteAnalyticsIncidents,
    workload: require("../operations/site-analytics-workload")
        .loadSiteAnalyticsWorkload
};

const { reportHtml } =
    require("../reports/site-analytics-report");

const url = process.env.TEST_DATABASE_URL;

test(
    "Site Analytics PostgreSQL integration and tenant isolation",
    { skip: !url, timeout: 60000 },
    async () => {

        const target = new URL(url);

        assert.ok(
            ["localhost", "127.0.0.1"].includes(target.hostname)
        );

        assert.equal(target.pathname, "/aegis_test");

        const admin = new Pool({ connectionString: url });
        const db = `site_analytics_${process.pid}_${Date.now()}`;

        let pool;
        let created = false;

        try {

            await admin.query(
                `CREATE DATABASE ${db} TEMPLATE template0`
            );

            created = true;
            target.pathname = `/${db}`;

            pool = new Pool({
                connectionString: target.toString(),
                options: "-c timezone=UTC",
                max: 1
            });

            await pool.query("DROP SCHEMA public CASCADE");

            await pool.query(
                fs.readFileSync(
                    path.join(
                        __dirname,
                        "fixtures/guard-operational-production-schema.sql"
                    ),
                    "utf8"
                )
            );

            await pool.query(
                "SET search_path=public,pg_catalog; SET check_function_bodies=on"
            );

            await pool.query(
                fs.readFileSync(
                    path.join(
                        __dirname,
                        "../database/2026-12-05-guard-operational-intelligence.sql"
                    ),
                    "utf8"
                )
            );

            await pool.query(fs.readFileSync(path.join(__dirname,
                "../database/2026-12-07-site-analytics-requirements.sql"),"utf8"));

            await pool.query(`
                INSERT INTO companies
                    (id, name, site_prefix, timezone)
                VALUES
                    (1, 'Synthetic Company', 'SYN', 'Europe/Athens'),
                    (2, 'External Company', 'EXT', 'Europe/Athens');

                INSERT INTO sites
                    (id, company_id, name, site_number, site_code, status)
                VALUES
                    (1, 1, 'Synthetic North', 1, 'SYN-001', 'active'),
                    (2, 2, 'External Private Site', 1, 'EXT-001', 'active'),
                    (3, 1, 'Inactive Site', 2, 'SYN-002', 'inactive');

                INSERT INTO users (id,full_name,username,password_hash,company_id)
                VALUES (1,'Synthetic Admin','synthetic-admin','synthetic-hash',1);

                INSERT INTO guards
                    (id, site_id, full_name, username)
                VALUES
                    (1, 1, 'Synthetic Guard', 'synthetic'),
                    (2, 2, 'External Guard', 'external');

                INSERT INTO guard_sessions
                    (id, guard_id, site_id, login_time, logout_time,
                     scheduled_shift_start, scheduled_shift_end)
                SELECT
                    1, 1, 1,
                    d + interval '8 hours 30 minutes',
                    d + interval '16 hours',
                    d + interval '8 hours',
                    d + interval '16 hours'
                FROM (
                    SELECT date_trunc(
                        'day',
                        NOW() AT TIME ZONE 'Europe/Athens'
                    ) - interval '1 day' AS d
                ) day;

                INSERT INTO guard_operational_history
                    (company_id, guard_id, site_id, session_id,
                     guard_name, site_name, operational_state,
                     severity, reason_code, description,
                     source_type, source_key,
                     source_started_at, source_start_basis,
                     source_ended_at, source_end_basis,
                     started_at, ended_at, resolution_reason)
                SELECT
                    1, 1, 1, id,
                    'Synthetic Guard', 'Synthetic North',
                    'on_duty', 'normal', 'DUTY_SESSION',
                    'Synthetic completed duty',
                    'session', 'synthetic-session-1',
                    login_time AT TIME ZONE 'Europe/Athens',
                    'session_login',
                    logout_time AT TIME ZONE 'Europe/Athens',
                    'session_logout',
                    NOW(), NOW(), 'session_ended'
                FROM guard_sessions WHERE id = 1;

                INSERT INTO scheduled_shifts
                    (site_id,scheduled_start,scheduled_end,shift_label)
                SELECT 1, d+interval '8 hours',d+interval '16 hours','08:00–16:00'
                FROM (SELECT date_trunc('day',NOW() AT TIME ZONE 'Europe/Athens')-interval '1 day' AS d) q;
                INSERT INTO incidents
                    (id, company_id, site_id, guard_ref,
                     guard_session_id, status, trigger_time,priority)
                VALUES
                    (1, 1, 1, 1, 1, 'active', NOW()-interval '1 minute','High'),
                    (2, 2, 2, 2, NULL, 'active', NOW()-interval '1 minute','Critical'),
                    (4, 1, 1, 1, NULL, 'resolved', NOW()+interval '1 hour','High');
                -- A legacy incident without a canonical receipt, in the disposable test DB only.
                ALTER TABLE incidents DISABLE TRIGGER guard_ops_incident_source;
                INSERT INTO incidents (id,company_id,site_id,guard_ref,status,trigger_time,priority)
                VALUES (3,1,1,1,'resolved',NOW()-interval '2 days',' CRITICAL ');
                ALTER TABLE incidents ENABLE TRIGGER guard_ops_incident_source;
                -- The incident writer uses instants interpreted in the database session's UTC zone.
                -- Row 4 deliberately tests exclusion of a known future instant.

                INSERT INTO guard_operational_history
                    (company_id, guard_id, site_id, session_id,
                     guard_name, site_name, operational_state,
                     severity, reason_code, description,
                     source_type, source_key, incident_id,
                     source_started_at, source_start_basis,
                     started_at)
                VALUES
                    (1, 1, 1, 1,
                     'Synthetic Guard', 'Synthetic North',
                     'critical', 'critical', 'PANIC_OPEN',
                     'Synthetic incident', 'incident',
                     'synthetic-incident-1', 1,
                     NOW(), 'incident_trigger', NOW());
                UPDATE guard_operational_history SET acknowledged_by=1,acknowledged_at=NOW()
                WHERE incident_id=1;

                INSERT INTO guard_operational_history
                    (company_id,guard_id,site_id,guard_name,site_name,operational_state,severity,
                    reason_code,description,source_type,source_key,incident_id,started_at,ended_at,
                    resolution_reason,acknowledged_by,acknowledged_at)
                VALUES (1,1,1,'Synthetic Guard','Synthetic North','critical','critical',
                    'PANIC_OPEN','Legacy resolved incident','incident','synthetic-incident-3',3,
                    NOW()-interval '1 day',NOW(),'source_recovered',1,NOW()-interval '1 day');
                INSERT INTO guard_operational_history
                    (company_id,guard_id,site_id,guard_name,site_name,operational_state,severity,
                    reason_code,description,source_type,source_key,started_at,ended_at,resolution_reason)
                VALUES (1,1,1,'Synthetic Guard','Synthetic North','attention','attention',
                    'PATROL_MISSED','Synthetic assessment','patrol','synthetic-attention',
                    NOW(),NOW(),'source_recovered');

                INSERT INTO guard_operational_occurrences
                    (company_id, source_key, site_id, schedule_type,
                     local_at, timezone, scheduled_at,
                     correction_key, owner_count, coverage_limited)
                VALUES
                    (1, 'synthetic-patrol-1', 1, 'manual',
                     (NOW() - interval '1 hour')
                         AT TIME ZONE 'Europe/Athens',
                     'Europe/Athens',
                     NOW() - interval '1 hour',
                     'synthetic-correction-1', 0, true);

                UPDATE guard_operational_runtime
                SET activated_at = NOW() - interval '2 days',
                    last_success_at = NOW(),
                    last_failure_at = NULL,
                    work_backlog = false
                WHERE singleton = true;
            `);

            const overview =
                await loadSiteAnalyticsOverview(pool, 1);

            assert.equal(overview.total_sites, 1);
            assert.equal(overview.sites[0].site_id, 1);
            assert.equal(overview.sites[0].assigned_guards, 1);
            assert.equal(overview.sites[0].active_incidents, 1);
            assert.equal(overview.sites[0].total_incidents, 2);
            const { rows: receiptCheck } = await pool.query(`
                SELECT id, guard_ops_source_time('incident','trigger_time',
                    to_jsonb(i)->>'trigger_time',id::text) <= NOW() AS occurred
                FROM incidents i WHERE id IN (1,4) ORDER BY id
            `);
            assert.deepEqual(receiptCheck.map(r=>r.occurred),[true,false]);

            const data = {};

            for (const [key, load] of Object.entries(loaders)) {

                data[key] = await load(pool, 1, 1, 7);

                assert.equal(data[key].status, "ok");
                assert.equal(data[key].site_id, 1);

                await assert.rejects(
                    () => load(pool, 1, 2, 7),
                    error => error.analyticsStatus === 404
                );

                await assert.rejects(
                    () => load(pool, 1, 3, 7),
                    error => error.analyticsStatus === 404
                );
            }

            assert.equal(data.trend.points.length, 7);
            assert.equal(data.trend.points.at(-1).attention_breakdown.PATROL_MISSED,1);
            assert.equal(data.trend.points.at(-1).attention,1);
            assert.equal(data.trend.points.reduce((n,p)=>n+p.panic_incidents,0),2);

            assert.ok(
                data.trend.points.some(
                    p => p.data_status === "unavailable"
                )
            );

            for (const days of [30, 90]) {
                const trend = await loaders.trend(
                    pool, 1, 1, days
                );
                assert.equal(trend.points.length, days);
            }

            assert.equal(
                data.coverage.verified_sessions, 1
            );

            assert.equal(
                data.coverage.recorded_schedule_minutes, 480
            );

            assert.equal(
                data.coverage.verified_covered_minutes, 450
            );

            assert.equal(
                data.coverage.verified_coverage_percent, 93.8
            );

            assert.equal(data.coverage.recorded_required_minutes,480);
            assert.equal(data.coverage.verified_required_covered_minutes,450);
            assert.equal(data.coverage.required_schedule_complete,false);
            assert.equal(data.punctuality.late, 1);

            assert.equal(
                data.punctuality.average_late_minutes, 30
            );

            assert.equal(
                data.patrols.patrols.manual.total, 1
            );

            assert.equal(
                data.patrols.patrols.manual.unknown, 1
            );

            assert.equal(
                data.patrols.patrols.manual.completion_percent,
                null
            );

            assert.equal(data.incidents.recorded_incidents,2);
            assert.equal(data.incidents.high_priority_incidents,2);
            assert.equal(data.incidents.legacy_calendar_date_incidents,1);
            assert.equal(data.incidents.acknowledged_incidents,2);
            assert.equal(data.incidents.acknowledgement_samples,1);
            assert.equal(data.incidents.unknown_acknowledgement_time,1);
            assert.equal(data.incidents.source_records,undefined);
            assert.equal(data.punctuality.late_evidence,undefined);
            assert.equal(data.patrols.patrols.manual.unknown_reasons.owner_not_unique,1);
            const audit=await loaders.incidents(pool,1,1,7,{includeEvidence:true});
            assert.deepEqual(audit.source_records.map(r=>Number(r.incident_id)),[1,3]);
            const starts=await loaders.punctuality(pool,1,1,7,{includeEvidence:true});
            assert.equal(starts.late_evidence[0].deviation_minutes,30);

            assert.equal(
                data.workload.verified_guard_hours, 7.5
            );

            assert.equal(data.workload.fatigue_risk, null);
            assert.equal(data.workload.stability_score, null);

            const html = reportHtml({
                companyId: 1,
                site: overview.sites[0],
                days: 7,
                overviewAt: overview.updated_at,
                data,
                generatedAt: new Date().toISOString()
            });

            assert.match(html, /Synthetic North/);
            assert.match(html, /93\.8%/);
            assert.doesNotMatch(html, /External Private Site/);

            await pool.query(`
                UPDATE guard_operational_runtime
                SET last_success_at = NOW() - interval '1 day'
                WHERE singleton = true
            `);

            const stale = await loaders.coverage(pool, 1, 1, 7);

            assert.equal(stale.current_duty_status, "unknown");
            assert.equal(stale.guards_on_duty, null);

        } finally {

            try {
                if (pool) await pool.end();

                if (created) {
                    await admin.query(`DROP DATABASE ${db}`);
                }
            } finally {
                await admin.end();
            }
        }
    }
); 
