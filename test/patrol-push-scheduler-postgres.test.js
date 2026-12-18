const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { Pool, types } = require('pg');
const { PATROL_TIMING } = require('../patrol/lifecycle');

const databaseUrl = process.env.TEST_DATABASE_URL;
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('async function runPatrolPushScheduler()');
const end = source.indexOf('app.post("/push/test"', start);
assert.ok(start > 0 && end > start);
const schedulerSource = source.slice(start, end);

test('actual patrol push scheduler SQL: production schema, all patrol types and archived-site exclusion', {
  skip: !databaseUrl && 'TEST_DATABASE_URL required', timeout: 90000,
}, async t => {
  const url = new URL(databaseUrl);
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(url.hostname), 'isolated PostgreSQL only');
  const admin = new Pool({ connectionString: url.toString() });
  const name = `push_scheduler_${process.pid}_${Date.now()}`;
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
  url.pathname = '/' + name;
  // Preserve source microseconds when reusing timestamps in completion fixtures.
  const pool = new Pool({ connectionString: url.toString(), options: '-c statement_timeout=5000', max: 4,
    types: { getTypeParser: (oid, format) => oid === 1114 ? value => value : types.getTypeParser(oid, format) } });
  const queries = [], reminders = [], telemetry = [], errors = [];
  let dueSql, fullRows = [];
  const verified = { fullQuery: false, randomExclusion: false, companyMismatch: false, completedSuppression: false };
  try {
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query(fs.readFileSync(path.join(root, 'test/fixtures/guard-operational-production-schema.sql'), 'utf8'));
    await pool.query('SET search_path=public,pg_catalog');
    // Keep the real NOW() expression and complete query intact. Choose a valid
    // company timezone whose current hour is noon, avoiding midnight test flakes.
    const utcHour = Number((await pool.query("SELECT EXTRACT(HOUR FROM clock_timestamp() AT TIME ZONE 'UTC') AS h")).rows[0].h);
    const offset = ((12 - utcHour + 12) % 24) - 12;
    const timezone = offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
    await pool.query(`INSERT INTO companies(id,name,site_prefix,status,timezone) VALUES
      (1,'Synthetic Active Company','AAA','active',$1),
      (2,'Synthetic Pilot Company','BBB','pilot',$1),
      (3,'Synthetic Paused Company','CCC','suspended',$1);
    `, [timezone]);
    await pool.query(`INSERT INTO sites(id,company_id,name,status,site_number,site_code) VALUES
      (1,1,'Active Synthetic','active',1,'AAA-001'),
      (2,1,'Inactive Synthetic','inactive',2,'AAA-002'),
      (3,1,'Archived Synthetic','archived',3,'AAA-003'),
      (4,2,'Pilot Synthetic','active',1,'BBB-001'),
      (5,3,'Paused Company Site','active',1,'CCC-001');
      INSERT INTO guards(id,site_id,full_name,username) SELECT id,id,'Synthetic Guard '||id,'synthetic.push.'||id FROM sites;
      INSERT INTO patrol_points(id,site_id,point_name) SELECT id,id,'Synthetic Point '||id FROM sites;`);
    await pool.query(`INSERT INTO guard_sessions(id,guard_id,site_id,login_time,last_heartbeat,scheduled_shift_start,scheduled_shift_end,scheduled_shift_start_at,scheduled_shift_end_at,scheduled_shift_timezone)
      SELECT s.id,s.id,s.id,(NOW() AT TIME ZONE c.timezone)-INTERVAL '1 hour',NOW(),
        (NOW() AT TIME ZONE c.timezone)-INTERVAL '1 hour',(NOW() AT TIME ZONE c.timezone)+INTERVAL '2 hours',NOW()-INTERVAL '1 hour',NOW()+INTERVAL '2 hours',c.timezone
      FROM sites s JOIN companies c ON c.id=s.company_id;
      INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,active,start_time,interval_hours,created_at)
      SELECT s.id*10+1,s.id,s.id,'recurring',true,((NOW() AT TIME ZONE c.timezone)+INTERVAL '5 minutes')::time,24,NOW()-INTERVAL '2 days'
      FROM sites s JOIN companies c ON c.id=s.company_id;
      INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,active,scheduled_date,scheduled_time)
      SELECT s.id*10+2,s.id,s.id,'manual',true,(NOW() AT TIME ZONE c.timezone)::date,
        ((NOW() AT TIME ZONE c.timezone)+INTERVAL '5 minutes')::time
      FROM sites s JOIN companies c ON c.id=s.company_id;
      INSERT INTO random_patrol_days(id,company_id,site_id,patrol_point_id,local_date,timezone,configured_count)
      SELECT s.id,s.company_id,s.id,s.id,(NOW() AT TIME ZONE c.timezone)::date,c.timezone,1
      FROM sites s JOIN companies c ON c.id=s.company_id;
      INSERT INTO random_patrol_occurrences(id,random_patrol_day_id,company_id,site_id,patrol_point_id,sequence_number,scheduled_at)
      SELECT s.id*10+3,s.id,s.company_id,s.id,s.id,1,(NOW() AT TIME ZONE c.timezone)+INTERVAL '5 minutes'
      FROM sites s JOIN companies c ON c.id=s.company_id;`);
    // Existing archived source rows precede the additive INSERT boundary.
    await pool.query(fs.readFileSync(path.join(root, 'database/2026-12-05-guard-operational-intelligence.sql'), 'utf8'));
    await pool.query(fs.readFileSync(path.join(root, 'database/2026-12-11-archived-site-operational-boundary.sql'), 'utf8'));
    const context = {
      patrolPushSchedulerRunning: false, PATROL_TIMING,
      ...require('../operations/guard-shift-clock'),
      ...require('../patrol/recurring-slots'),
      ...require('../patrol/occurrence-window'),
      pool: { query: async (...args) => { queries.push(args[0]); dueSql = args[0]; return pool.query(...args); } },
      sendPatrolReminderPushIfNeeded: async value => { reminders.push(value); return { status: 'sent' }; },
      systemStatusService: { recordPatrolSchedulerRun: async value => { telemetry.push(value); } },
      console: { error: (...args) => errors.push(args) },
    };
    vm.runInNewContext(schedulerSource + '\nthis.run = runPatrolPushScheduler;', context);
    const identity = rows => rows.map(r => `${r.site_id}:${r.schedule_type}`).sort();
    const expected = [1,2,4].flatMap(id => ['recurring','manual','random'].map(type => `${id}:${type}`)).sort();

    await t.test('entire unmodified scheduler query executes; eligible active/inactive/pilot recurring/manual/random reminders survive', async () => {
      await context.run();
      assert.deepEqual(errors, [], 'scheduler must not swallow a runtime SQL failure');
      assert.equal(telemetry.length, 1);
      assert.equal(telemetry[0].status, 'operational');
      assert.equal(queries.length, 1, 'real scheduler executes its complete CTE query');
      const rows = (await pool.query(dueSql)).rows;
      fullRows = rows;
      assert.deepEqual(identity(rows), expected);
      assert.deepEqual(reminders.map(r => `${r.siteId}:${r.scheduleType}`).sort(), expected);
      assert.equal(telemetry[0].metadata.due_patrols, 9);
      assert.equal(context.patrolPushSchedulerRunning, false);
      verified.fullQuery = true;
    });
    await t.test('random_slots itself excludes archived and paused-company sources, independent of the final session join', async () => {
      const select = dueSql.indexOf('\n      SELECT\n        e.schedule_id');
      assert.ok(select > 0);
      const rows = (await pool.query(dueSql.slice(0, select) + '\nSELECT * FROM random_slots ORDER BY site_id')).rows;
      assert.deepEqual(rows.map(r => r.site_id), [1,2,4]);
      assert.equal(Number((await pool.query('SELECT count(*) n FROM random_patrol_occurrences WHERE site_id=3')).rows[0].n), 1,
        'the archived historical occurrence remains stored');
      verified.randomExclusion = true;
    });
    await t.test('company/site mismatch is excluded; completed random/manual/recurring reminders remain suppressed', async () => {
      await pool.query(`INSERT INTO random_patrol_occurrences(id,random_patrol_day_id,company_id,site_id,patrol_point_id,sequence_number,scheduled_at)
        SELECT 99,4,2,1,1,2,(NOW() AT TIME ZONE timezone)+INTERVAL '5 minutes' FROM companies WHERE id=2;`);
      assert.deepEqual(identity((await pool.query(dueSql)).rows), expected, 'no cross-company random occurrence is added');
      verified.companyMismatch = true;
      const due = (await pool.query(dueSql)).rows.filter(r => r.site_id === 1);
      for (const row of due) await pool.query(`INSERT INTO patrol_logs(site_id,guard_id,session_id,point_id,schedule_id,schedule_type,scheduled_at,random_occurrence_id,completion_status,patrol_time)
        VALUES(1,1,1,1,$1,$2,$3,$4,'completed',NOW())`, [row.schedule_type === 'random' ? null : row.schedule_id,
        row.schedule_type,row.scheduled_at,row.schedule_type === 'random' ? row.schedule_id : null]);
      assert.deepEqual(identity((await pool.query(dueSql)).rows), expected.filter(value => !value.startsWith('1:')));
      verified.completedSuppression = true;
    });
    console.log('PATROL_PUSH_QUERY_POSTGRES_EVIDENCE', JSON.stringify({
      schemaFixtureSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'test/fixtures/guard-operational-production-schema.sql'))).digest('hex'),
      completeQuerySha256: crypto.createHash('sha256').update(dueSql).digest('hex'),
      siteStates: ['active','inactive','archived'], eligibleSites: [...new Set(fullRows.map(row => row.site_id))].sort(), reminders: fullRows.length, verified,
      archivedRandomOccurrencesStored: 1, companyMismatchExcluded: verified.companyMismatch, completedSuppression: verified.completedSuppression,
      liveProviderCalls: 0, mockedReminderCalls: reminders.length, errors,
    }));
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  }
});
