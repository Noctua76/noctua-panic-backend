const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");
const {
  PATROL_SITES_SQL, SUPERVISOR_PENDING_PATROLS_SQL, MISSED_PATROLS_SQL, COMPLETED_PATROLS_SQL, RANDOM_PATROLS_SQL,
} = require("../patrol/dashboard-occurrences");

const connectionString = process.env.TEST_DATABASE_URL;
const fixture = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

test("Patrols projections agree on occurrence identity, lifecycle and the site's company day", {
  skip: !connectionString, timeout: 90000,
}, async t => {
  const url = new URL(connectionString);
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
  const admin = new Pool({ connectionString });
  const db = `patrol_dashboard_${process.pid}`;
  await admin.query(`CREATE DATABASE ${db} TEMPLATE template0`);
  url.pathname = db;
  const pool = new Pool({ connectionString: url.toString() });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${db} WITH (FORCE)`);
    await admin.end();
  });
  await pool.query("DROP SCHEMA public CASCADE");
  await pool.query(fixture("test/fixtures/guard-operational-production-schema.sql"));
  await pool.query("SET search_path=public,pg_catalog");
  await pool.query(`
    INSERT INTO companies(id, name, site_prefix, timezone) VALUES
      (1,'Synthetic Athens','ATH','Europe/Athens'), (2,'Synthetic London','LON','Europe/London');
    INSERT INTO sites(id,company_id,name,location,site_number,site_code) VALUES
      (1,1,'Athens Site','Synthetic',1,'ATH-001'), (2,2,'London Site','Synthetic',1,'LON-001');
    INSERT INTO guards(id,full_name,username,site_id,password_hash) VALUES
      (1,'Synthetic Guard','fixture.guard',1,'SYNTHETIC');
    INSERT INTO patrol_points(id,site_id,point_name,active) VALUES
      (1,1,'Same Point',true), (2,2,'London Point',true);
    INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,active,created_at,start_time,interval_hours) VALUES
      (11,1,1,'recurring',true,'2026-09-15 00:00','14:45',4);
    INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,active,scheduled_date,scheduled_time) VALUES
      (12,1,1,'manual',true,'2026-09-16','14:45'),
      (13,1,1,'manual',true,'2026-09-16','16:00'),
      (21,2,2,'manual',true,'2026-03-29','02:15'),
      (22,2,2,'manual',true,'2026-10-25','01:30');
    INSERT INTO random_patrol_days(id,company_id,site_id,patrol_point_id,local_date,timezone,configured_count,generation_type) VALUES
      (31,1,1,1,'2026-09-16','Europe/Athens',3,'full_day'),
      (41,2,2,2,'2026-03-28','America/New_York',1,'full_day');
    INSERT INTO random_patrol_occurrences(id,random_patrol_day_id,company_id,site_id,patrol_point_id,sequence_number,scheduled_at) VALUES
      (31,31,1,1,1,1,'2026-09-16 14:45'),(32,31,1,1,1,2,'2026-09-16 16:00'),
      (41,41,2,2,2,1,'2026-03-28 23:30');
    INSERT INTO guard_sessions(id,guard_id,site_id,login_time,scheduled_shift_start,scheduled_shift_end) VALUES
      (1,1,1,'2026-09-16 06:55','2026-09-16 07:00','2026-09-16 15:00');
    INSERT INTO patrol_logs(id,site_id,point_id,patrol_time,scheduled_at,schedule_id,schedule_type,completion_status,delay_minutes) VALUES
      (51,1,1,'2026-09-16 11:41','2026-09-16 14:45',11,'recurring','completed',0),
      (52,1,1,'2026-09-16 07:49','2026-09-16 10:45',11,NULL,'completed',4);
  `);

  const date = "2026-09-16";
  const sites = async (now, company = 1) =>
    (await pool.query(PATROL_SITES_SQL, [company, null, null, null, null, now])).rows;
  const range = (now, company = 1, site = 1, day = date) => [company, site, null, day, day, now];
  const random = async args => (await pool.query(RANDOM_PATROLS_SQL, args)).rows;
  const missed = async args => (await pool.query(MISSED_PATROLS_SQL, [...args, "all"])).rows;
  const completed = async args => (await pool.query(COMPLETED_PATROLS_SQL, [...args, "all", "all"])).rows;

  await t.test("same point and time preserve routine, manual and random identities", async () => {
    const now = "2026-09-16T11:42:00Z";
    const [site] = await sites(now);
    const sameSlot = site.upcoming_patrols.filter(row => row.scheduled_at === "2026-09-16T11:45:00.000Z");
    assert.deepEqual(sameSlot.map(row => row.schedule_type).sort(), ["manual", "random"]);
    assert.equal(new Set(sameSlot.map(row => row.occurrence_key)).size, 2);
    assert.ok(site.upcoming_patrols.some(row => row.schedule_type === "recurring" && row.scheduled_at === "2026-09-16T15:45:00.000Z"));
    assert.notEqual(site.next_patrol_type, "recurring");
    const history = await completed(range(now));
    assert.deepEqual(history.map(row => [row.id, row.schedule_type, row.display_status]), [
      [51, "recurring", "completed"], [52, "recurring", "completed"],
    ]);
    assert.equal(site.completed_count, history.length);
    assert.equal(history[0].scheduled_at_utc, "2026-09-16T11:45:00.000Z");
  });

  await t.test("5 minutes, exact start, shift end and 2 hours agree across queries", async () => {
    for (const [iso, first, second] of [
      ["11:39:59.999", "scheduled", "scheduled"],
      ["11:40:00.000", "due_soon", "scheduled"],
      ["11:45:00.000", "overdue", "scheduled"],
      ["11:59:59.999", "overdue", "scheduled"],
      ["12:00:00.000", "missed", "scheduled"],
      ["14:59:59.999", "missed", "overdue"],
      ["15:00:00.000", "missed", "missed"],
    ]) {
      const now = `${date}T${iso}Z`;
      const [site] = await sites(now);
      const daily = await random(range(now));
      const history = await missed(range(now));
      for (const [i, expected] of [first, second].entries()) {
        const row = daily[i];
        const key = `random-missed-${row.occurrence_id}`;
        const queueRecord = site.upcoming_patrols.find(row => row.occurrence_key === key);
        assert.equal(row.status, expected);
        assert.equal(queueRecord.status, expected);
        assert.equal(row.scheduled_at_utc, queueRecord.scheduled_at);
        assert.equal(history.some(row => row.id === key), expected === "missed");
        if (expected === "missed") {
          assert.equal(history.find(row => row.id === key).missed_reason, i === 0 ? "shift_end" : null);
          assert.notEqual(site.next_patrol_occurrence_key, key);
        }
      }
    }
  });

  await t.test("a late Random scan takes precedence over Missed and cannot close a manual slot", async () => {
    await pool.query(`INSERT INTO patrol_logs(id,site_id,point_id,patrol_time,scheduled_at,random_occurrence_id,schedule_type,completion_status,delay_minutes)
      VALUES(53,1,1,'2026-09-16 12:04','2026-09-16 14:45',31,'random','completed_late',19)`);
    const args = range("2026-09-16T12:06:00Z");
    const [site] = await sites(args[5]);
    assert.equal((await random(args))[0].status, "completed_late");
    assert.ok((await missed(args)).some(row => row.id === "manual-missed-12"));
    assert.ok(!site.upcoming_patrols.some(row => row.occurrence_key === "random-missed-31"));
    const history = await completed(args);
    assert.equal(history[0].display_status, "completed_late");
    assert.equal(history[0].schedule_type, "random");
    assert.equal(site.completed_count, history.length);
  });

  await t.test("tenant fence and company day hold across midnight and DST", async () => {
    assert.equal((await sites("2026-09-16T22:30:00Z"))[0].local_date, "2026-09-17");
    assert.equal((await sites("2026-09-16T22:30:00Z", 2))[0].local_date, "2026-09-16");
    const spring = await sites("2026-03-29T00:55:00Z", 2);
    assert.equal(spring[0].upcoming_patrols.find(row => row.schedule_type === "manual").scheduled_at, "2026-03-29T01:15:00.000Z");
    const changedZone = await random(range("2026-03-29T00:55:00Z", 2, 2, "2026-03-29"));
    assert.equal(changedZone[0].local_date, "2026-03-29");
    assert.equal(changedZone[0].scheduled_at, "2026-03-29T04:30:00.000");
    const fall = await sites("2026-10-25T01:26:00Z", 2);
    assert.equal(fall[0].next_patrol, "2026-10-25T01:30:00.000Z");
    assert.equal(fall[0].patrol_status, "due_soon");
    assert.equal((await random(range("2026-03-29T00:55:00Z", 1, 2, "2026-03-29"))).length, 0);
    assert.equal((await missed(range("2026-09-16T12:06:00Z", 2))).length, 0);
    assert.equal((await completed(range("2026-09-16T12:06:00Z", 2))).length, 0);
  });

  await t.test("Supervisor keeps pending patrols across Athens midnight without widening tenant scope", async () => {
    await pool.query(`
      INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,active,scheduled_date,scheduled_time) VALUES
        (14,1,1,'manual',true,'2026-09-16','23:55'),
        (15,1,1,'manual',true,'2026-09-17','00:01');
    `);
    const pending = async (now, company = 1) =>
      (await pool.query(SUPERVISOR_PENDING_PATROLS_SQL, [company, null, null, null, null, now])).rows;
    const [before] = await pending("2026-09-16T20:58:00Z");
    const [after] = await pending("2026-09-16T21:02:00Z");
    const slot = rows => rows.upcoming_patrols.filter(row => ["manual-missed-14", "manual-missed-15"].includes(row.occurrence_key));
    assert.deepEqual(slot(before).map(row => row.status), ["overdue", "due_soon"]);
    assert.deepEqual(slot(after).map(row => row.status), ["overdue", "overdue"]);
    assert.ok(!(await sites("2026-09-16T21:02:00Z"))[0].upcoming_patrols.some(row => row.occurrence_key === "manual-missed-14"));
    assert.deepEqual(await pending("2026-09-16T21:02:00Z", 2), []);
  });

  await t.test("a company inactive interval suppresses all three occurrence types consistently", async () => {
    await pool.query(`INSERT INTO company_inactive_intervals(id,company_id,started_at,ended_at)
      VALUES(61,1,'2026-09-16 11:40Z','2026-09-16 11:50Z')`);
    const now = "2026-09-16T12:06:00Z";
    const [site] = await sites(now);
    const args = range(now);
    assert.ok(!site.upcoming_patrols.some(row => row.scheduled_at === "2026-09-16T11:45:00.000Z"));
    assert.ok(!(await missed(args)).some(row => row.scheduled_at_utc === "2026-09-16T11:45:00.000Z"));
    assert.ok(!(await completed(args)).some(row => row.scheduled_at_utc === "2026-09-16T11:45:00.000Z"));
    assert.deepEqual((await random(args)).map(row => row.occurrence_id), ["32"]);
  });
});
