const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { Pool } = require("pg");
const shiftClock = require("../operations/guard-shift-clock");
const recurring = require("../patrol/recurring-slots");
const windows = require("../patrol/occurrence-window");
const { PATROL_TIMING } = require("../patrol/lifecycle");
const { PATROL_SITES_SQL, COMPLETED_PATROLS_SQL } = require("../patrol/dashboard-occurrences");
const fixture = file => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const source = fixture("server.js").replace(/\r\n/g, "\n");

function section(start, end) {
  const offset = source.indexOf(start);
  const boundary = source.indexOf(end, offset + start.length);
  assert.ok(offset >= 0 && boundary > offset, start);
  return source.slice(offset, boundary);
}

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test("actual check-in, guard access, coverage, QR, dashboard and reminder SQL agree across shifts and recurrence age", {
  skip: !process.env.TEST_DATABASE_URL && "isolated PostgreSQL required", timeout: 60000,
}, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = new Pool({ connectionString: url.toString() });
  const database = `patrol_shift_clock_${process.pid}`;
  await admin.query(`CREATE DATABASE ${database} TEMPLATE template0`);
  url.pathname = "/" + database;
  const pool = new Pool({ connectionString: url.toString(), max: 4 });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${database}`);
    await admin.end();
  });
  const db = (sql, params) => pool.query(sql, params);
  const migration = fixture("database/2026-12-18-guard-session-shift-instants.sql");
  await db("DROP SCHEMA public CASCADE");
  await db(fixture("test/fixtures/guard-operational-production-schema.sql"));
  await db("SET search_path=public,pg_catalog; SET TIME ZONE 'UTC'");
  await db(`
    ALTER TABLE guard_sessions DROP scheduled_shift_start_at, DROP scheduled_shift_end_at, DROP scheduled_shift_timezone;
    INSERT INTO companies(id,name,site_prefix,timezone) VALUES
      (1,'Synthetic Athens','ATH','Europe/Athens'),(2,'Synthetic London','LON','Europe/London');
    INSERT INTO sites(id,company_id,name,site_number,site_code,shift_rules,status) VALUES
      (1,1,'Athens fixture',1,'ATH-001','{"shifts":[{"start":"07:00","end":"15:00"},{"start":"15:00","end":"23:00"}]}','active'),
      (2,2,'London fixture',1,'LON-001','{"shifts":[{"start":"07:00","end":"15:00"},{"start":"15:00","end":"23:00"}]}','active');
    INSERT INTO guards(id,site_id,full_name,username) SELECT id, id,'Synthetic guard '||id,'synthetic.guard.'||id FROM sites;
    INSERT INTO patrol_points(id,site_id,point_name,qr_token) SELECT id,id,'Synthetic point '||id,('00000000-0000-4000-8000-00000000000'||id)::uuid FROM sites;
    INSERT INTO guard_sessions(id,guard_id,site_id,session_token,login_time,scheduled_shift_start,scheduled_shift_end)
      VALUES (70,2,2,'synthetic-legacy','2027-01-15 14:50','2027-01-15 15:00','2027-01-15 23:00');
  `);
  await db(fixture("database/2026-12-05-guard-operational-intelligence.sql"));
  await db(fixture("database/2026-12-16-guards-operations-review.sql"));
  await db(migration);
  await db(fixture("database/2026-12-18-guard-attendance-instants.sql"));

  let now = "2027-01-15T12:50:00Z";
  const setTime = iso => { assert.ok(Number.isFinite(Date.parse(iso))); now = iso; };
  const timeSql = sql => sql.replace(/\bNOW\(\)/gi, `TIMESTAMPTZ '${now}'`);
  const query = (sql, params) => db(timeSql(sql), params);
  const errors = [];
  const reminders = [];
  const context = {
    ...shiftClock, ...recurring, ...windows, ...require("../operations/guard-shift-history"), ...require("../patrol/scan-occurrence"), PATROL_TIMING,
    console: { log() {}, error(...args) { errors.push(args); } },
    pool: {
      query,
      connect: async () => {
        const c = await pool.connect();
        return { query: (sql, args) => c.query(timeSql(sql), args), release: () => c.release() };
      },
    },
    requireAuth() {}, requireGuardAuth() {},
    isTemporaryAccessExpired: expiry => expiry != null && Date.parse(expiry) <= Date.parse(now),
    blockReadOnlyMutation: () => false,
    READ_ONLY_GUARD_MUTATION_ALLOWLIST: new Set(),
    ACCESS_MODE_READ_ONLY: "read_only",
    archivedSiteResponse: res => res.status(403).json({ code: "SITE_ARCHIVED" }),
    getCompanyTimezone: async id => (await db("SELECT timezone FROM companies WHERE id=$1", [id])).rows[0].timezone,
    sendPatrolReminderPushIfNeeded: async entry => { reminders.push(entry); return { status: "sent" }; },
    systemStatusService: { recordPatrolSchedulerRun: async () => {} },
    patrolPushSchedulerRunning: false,
  };
  context.app = { get: (name, ...handlers) => { context[name] = handlers.at(-1); } };
  context.app.post = context.app.get;
  vm.createContext(context);

  const checkInQuery = section("      WITH company_gate AS (\n        SELECT login_company.status, login_site.shift_rules,", "      \`,\n      [guard.id");
  vm.runInContext("this.checkIn = (id, token) => pool.query(`" +
    checkInQuery + "`, [id, id, token, null, null]);", context);
  vm.runInContext(section("async function requireGuardAuth", "// AUTH CONTEXT TEST") +
    "\nthis.auth = requireGuardAuth;", context);
  vm.runInContext(section("async function syncScheduledShiftsForSession", 'app.post("/guard/login"') +
    "\nthis.closeExpired = expireGuardSessionsPastShiftGrace;", context);
  vm.runInContext(section('app.get(\n  "/guard/patrols/board"', "// ==========================\n// Push Notifications"), context);
  vm.runInContext(section('app.post("/patrol/scan"', 'app.post(\n  "/settings/sites/:siteId/patrol-points"'), context);
  vm.runInContext(section("async function runPatrolPushScheduler", 'app.post("/push/test"') +
    "\nthis.runReminders = runPatrolPushScheduler;", context);
  vm.runInContext(section('app.get("/dashboard/metrics"', "// DASHBOARD INCIDENT TIMELINE"), context);
  vm.runInContext(section('app.get(\n  "/guards/shifts/history"', "// ALL GUARDS"), context);

  async function guardRequest(token, route, body) {
    const req = { headers: { authorization: `Bearer ${token}` }, path: route, body };
    const res = response();
    let authorized = false;
    await context.auth(req, res, () => { authorized = true; });
    if (authorized && context[route]) await context[route](req, res);
    assert.deepEqual(errors.splice(0), [], route);
    return res;
  }
  const checkIn = async (id, token) => {
    const row = (await context.checkIn(id, token)).rows[0];
    assert.ok(row, "check-in persists a session");
    return row;
  };
  const dashboard = async company =>
    (await db(PATROL_SITES_SQL, [company, null, null, null, null, now])).rows;
  const coverage = async company => {
    const res = response();
    await context["/dashboard/metrics"]({ auth: { effective_company_id: company } }, res);
    assert.deepEqual(errors.splice(0), []);
    return res.body.guardsOnDuty;
  };
  const scan = (id, scheduleId) => guardRequest(`synthetic-${id}`, "/patrol/scan", {
    schedule_id: scheduleId, schedule_type: "recurring", qr_token: `00000000-0000-4000-8000-00000000000${id}`,
  });
  const iso = value => new Date(value).toISOString();
  const day = "2027-01-15";
  const history = async (company, date) => {
    const res = response();
    await context["/guards/shifts/history"]({ auth: { effective_company_id: company }, query: { date } }, res);
    assert.deepEqual(errors.splice(0), []);
    assert.equal(res.statusCode, 200);
    return res.body;
  };
  const bindCoverage = async (id, site, session, start, end) => {
    await db(`INSERT INTO scheduled_shifts(id,site_id,guard_id,scheduled_start,scheduled_end,shift_label)
      VALUES($1,$2,$2,$3,$4,'Synthetic Shift')`, [id, site, start, end]);
    await db(`INSERT INTO scheduled_shift_sessions(scheduled_shift_id,guard_session_id,guard_id,overlap_start)
      VALUES($1,$2,$3,$4)`, [id, session.id, site, start]);
  };
  const markedLogout = id => query(`UPDATE guard_sessions SET logout_time = CASE WHEN
    set_config('aegis.guard_logout_basis','Europe/Athens@'||md5(current_query()),true) IS NOT NULL
    THEN NOW() AT TIME ZONE 'Europe/Athens' END WHERE id=$1`, [id]);

  await t.test("attendance migration retains writer instants without altering wall time or guessing legacy provenance", async () => {
    const { rows:[login] } = await db(`INSERT INTO guard_sessions(guard_id,site_id,login_time)
      SELECT 2,2,CASE WHEN set_config('aegis.guard_login_basis','Europe/Athens@'||md5(current_query()),true) IS NOT NULL
        THEN NOW() AT TIME ZONE 'Europe/Athens' END
      RETURNING id,attendance_login_at=NOW() AS exact,
        login_time=(attendance_login_at AT TIME ZONE 'Europe/Athens') AS preserved`);
    assert.equal(login.exact, true);
    assert.equal(login.preserved, true);
    const { rows:[logout] } = await db(`UPDATE guard_sessions SET logout_time = CASE WHEN
      set_config('aegis.guard_logout_basis','database-session@'||md5(current_query()),true) IS NOT NULL THEN NOW() END
      WHERE id=$1 RETURNING attendance_logout_at=NOW() AS exact, logout_time=attendance_logout_at::timestamp AS preserved`,
    [login.id]);
    assert.deepEqual(logout, { exact:true, preserved:true });
    assert.equal((await db("SELECT attendance_login_at FROM guard_sessions WHERE id=70")).rows[0].attendance_login_at, null);
    await db("DELETE FROM guard_sessions WHERE id=$1", [login.id]);
  });
  await t.test("Event Logs uses one as-of instant, clips the grace period, and preserves proven and legacy history", async () => {
    setTime(`${day}T14:50:00Z`);
    const modern = await checkIn(2, "history-london");
    await bindCoverage(91, 2, modern, day + " 15:00", day + " 23:00");
    await bindCoverage(92, 1, { id: (await checkIn(1, "history-athens")).id }, day + " 15:00", day + " 23:00");
    setTime(`${day}T15:10:00Z`);
    const logs = await history(2, day);
    assert.equal(logs.timezone, "Europe/London");
    assert.deepEqual(logs.shifts.map(({ id }) => id), [91]);
    assert.deepEqual((await history(1, day)).shifts.map(({ id }) => id), [92]);
    const [active] = logs.shifts;
    assert.equal(active.shift_date, day);
    assert.equal(active.display_status, "on_duty");
    assert.equal(active.coverage_minutes, 10);
    assert.equal(active.shift_minutes, 480);
    assert.equal(active.sessions[0].login_time, day + "T14:50:00.000");
    assert.equal(active.sessions[0].coverage_minutes, 10);
    for (const [time, status] of [["23:00", "active"], ["23:10", "active"], ["23:15", "expired"]]) {
      setTime(`${day}T${time}:00Z`);
      const [ended] = (await history(2, day)).shifts;
      assert.equal(ended.display_status, "completed");
      assert.equal(ended.sessions[0].session_status, status);
      assert.equal(ended.coverage_minutes, 480);
      assert.equal(ended.coverage_percent, 100);
    }
    await markedLogout(modern.id);
    assert.equal((await history(2, day)).shifts[0].sessions[0].session_status, "closed");
    assert.equal((await history(2, day)).shifts[0].sessions[0].logout_time, day + "T23:15:00.000");
    await db("UPDATE guard_sessions SET logout_time=login_time WHERE session_token='history-athens'");

    await db("UPDATE guard_sessions SET logout_time='2027-01-15 23:10' WHERE id=70");
    await db(`INSERT INTO scheduled_shifts(id,site_id,guard_id,scheduled_start,scheduled_end,shift_label)
      VALUES(93,2,2,'2027-01-15 15:00','2027-01-15 23:00','Legacy');
      INSERT INTO scheduled_shift_sessions(scheduled_shift_id,guard_session_id,guard_id,overlap_start,overlap_end)
      VALUES(93,70,2,'2027-01-15 15:00','2027-01-15 23:00')`);
    const legacy = (await history(2, day)).shifts.find(row => row.id === 93);
    assert.equal(iso(legacy.shift_end_at), day + "T21:00:00.000Z");
    assert.equal(legacy.coverage_minutes, 480);
    assert.equal(legacy.sessions[0].logout_at, null, "uncertified historical logout remains uncertified");
    assert.equal((await db("SELECT logout_time::text FROM guard_sessions WHERE id=70")).rows[0].logout_time, day + " 23:10:00");
    await db("DELETE FROM scheduled_shifts WHERE id IN (91,92,93); DELETE FROM guard_sessions WHERE session_token IN ('history-london','history-athens')");
  });

  await t.test("Event Logs separates Athens and London bindings on the same shift row and unions identical instants", async () => {
    const date = "2027-01-21";
    const { rows: [legacy] } = await db(`
      INSERT INTO guard_sessions(guard_id,site_id,session_token,login_time,scheduled_shift_start,scheduled_shift_end,scheduled_shift_label)
      VALUES(2,2,'mixed-legacy',$1::date+'15:00'::time,$1::date+'15:00'::time,$1::date+'23:00'::time,'15:00–23:00')
      RETURNING id`, [date]);
    setTime(`${date}T21:10:00Z`);
    const modern = await checkIn(2, "mixed-london");
    assert.equal(modern.scheduled_shift_label, "15:00–23:00");
    await bindCoverage(101, 2, legacy, date + " 15:00", date + " 23:00");
    await db("UPDATE scheduled_shifts SET shift_label='15:00–23:00' WHERE id=101");
    await db(`INSERT INTO scheduled_shift_sessions(scheduled_shift_id,guard_session_id,guard_id,overlap_start)
      VALUES(101,$1,2,$2::timestamp)`, [modern.id, date + " 21:10"]);
    const stored = () => db(`SELECT to_jsonb(gs) AS values FROM guard_sessions gs
      WHERE gs.session_token IN ('mixed-legacy','mixed-london') ORDER BY gs.id`);
    const before = (await stored()).rows;
    const expectRow = (row, start, end, status, minutes, expiry, member) => {
      assert.equal(row.shift_start, `${date}T${start}:00.000`);
      assert.equal(row.shift_end, `${date}T${end}:00.000`);
      assert.equal(row.display_status, status);
      assert.equal(row.coverage_minutes, minutes);
      assert.equal(row.sessions.length, 1);
      assert.equal(iso(row.sessions[0].access_expires_at), `${date}T${expiry}:00.000Z`);
      assert.equal(row.sessions[0].guard_session_id, member);
    };
    setTime(`${date}T21:14:59Z`);
    assert.equal((await guardRequest("mixed-legacy", "/guard/patrols/board")).statusCode, 200);
    setTime(`${date}T21:15:00Z`);
    assert.equal((await guardRequest("mixed-legacy", "/guard/patrols/board")).statusCode, 401);

    setTime(`${date}T21:20:00Z`);
    const mixed = await history(2, date);
    assert.deepEqual(mixed.shifts.map(row => row.id), [101, 101], "Both sessions are linked to the same stored shift");
    assert.equal(new Set(mixed.shifts.map(row => row.shift_key)).size, 2);
    expectRow(mixed.shifts[0], "13:00", "21:00", "completed", 480, "21:15", legacy.id);
    expectRow(mixed.shifts[1], "15:00", "23:00", "on_duty", 10, "23:15", modern.id);
    assert.equal(mixed.shifts[1].sessions[0].login_time, date + "T21:10:00.000");
    assert.deepEqual((await history(2)).shifts.map(row => row.shift_key), mixed.shifts.map(row => row.shift_key));

    setTime(`${date}T21:15:00Z`);
    const overlapping = await checkIn(2, "mixed-overlapping");
    await bindCoverage(102, 2, overlapping, date + " 15:00", date + " 23:00");
    setTime(`${date}T21:20:00Z`);
    const consolidated = await history(2, date);
    assert.deepEqual(consolidated.shifts.map(row => row.shift_key), mixed.shifts.map(row => row.shift_key));
    const [closed, active] = consolidated.shifts;
    assert.equal(closed.coverage_minutes, 480);
    assert.equal(active.coverage_minutes, 10, "Five overlapping minutes count only once");
    assert.deepEqual(active.sessions.map(row => row.coverage_minutes), [10, 5]);
    assert.deepEqual(active.sessions.map(row => row.guard_session_id), [modern.id, overlapping.id]);

    for (const [time, status, accessible] of [
      ["23:00", "active", true], ["23:10", "active", true], ["23:15", "expired", false],
    ]) {
      setTime(`${date}T${time}:00Z`);
      const [legacyRow, modernRow] = (await history(2, date)).shifts;
      assert.equal(legacyRow.coverage_minutes, 480);
      assert.equal(modernRow.coverage_minutes, 110);
      assert.equal(modernRow.display_status, "partial_coverage");
      assert.deepEqual(modernRow.sessions.map(row => row.session_status), [status, status]);
      assert.equal((await guardRequest("mixed-london", "/guard/patrols/board")).statusCode, accessible ? 200 : 401);
    }
    assert.deepEqual((await stored()).rows, before);
    if (process.env.AEGIS_EVENT_LOGS_MIXED_FIXTURE) {
      fs.writeFileSync(process.env.AEGIS_EVENT_LOGS_MIXED_FIXTURE, JSON.stringify({ mixed, consolidated }));
    }
    await db(`DELETE FROM scheduled_shifts WHERE id IN (101,102);
      DELETE FROM guard_sessions WHERE session_token IN ('mixed-legacy','mixed-london','mixed-overlapping')`);
  });

  await t.test("Athens and London handover and the exact expiry govern API, coverage and periodic closure", async () => {
    for (const [site, delta] of [[1, 2], [2, 0]]) {
      setTime(`${day}T${14 - delta}:50:00Z`);
      const session = await checkIn(site, `synthetic-${site}`);
      assert.equal(session.scheduled_shift_label, "15:00–23:00");
      assert.equal(iso(session.scheduled_shift_start_at), `${day}T${15 - delta}:00:00.000Z`);
      assert.equal(iso(session.scheduled_shift_end_at), `${day}T${23 - delta}:00:00.000Z`);
      setTime(`${day}T${23 - delta}:14:59Z`);
      const board = await guardRequest(`synthetic-${site}`, "/guard/patrols/board");
      assert.equal(board.statusCode, 200);
      assert.equal(iso(board.body.session.shift_access_expires_at), `${day}T${23 - delta}:15:00.000Z`);
      assert.equal(await coverage(site), 1);
      setTime(`${day}T${23 - delta}:15:00Z`);
      assert.equal((await guardRequest(`synthetic-${site}`, "/guard/patrols/board")).statusCode, 401);
      assert.equal(await coverage(site), 0);
      assert.equal((await db("SELECT logout_time FROM guard_sessions WHERE id=$1", [session.id])).rows[0].logout_time, null);
      await context.closeExpired();
      const closed = (await db("SELECT status, logout_time IS NOT NULL AS closed FROM guard_sessions WHERE id=$1", [session.id])).rows[0];
      assert.deepEqual(closed, { status: "shift_boundary_timeout", closed: true });
    }
  });

  await t.test("legacy Athens wall times survive migration and company timezone changes apply at the next check-in", async () => {
    await db("UPDATE guard_sessions SET logout_time=NULL WHERE id=70");
    await db("UPDATE companies SET timezone='Europe/Paris' WHERE id=2");
    setTime(`${day}T21:14:59Z`);
    const legacy = await guardRequest("synthetic-legacy", "/guard/patrols/board");
    assert.equal(iso(legacy.body.session.shift_end_at), `${day}T21:00:00.000Z`);
    assert.equal(iso(legacy.body.session.shift_access_expires_at), `${day}T21:15:00.000Z`);
    assert.deepEqual((await db("SELECT scheduled_shift_end::text AS wall,scheduled_shift_end_at AS utc FROM guard_sessions WHERE id=70")).rows[0],
      { wall: "2027-01-15 23:00:00", utc: null });
    await db("UPDATE guard_sessions SET logout_time=login_time WHERE id=70");
    setTime(`${day}T13:50:00Z`);
    const modern = await checkIn(2, "synthetic-paris");
    assert.equal(iso(modern.scheduled_shift_end_at), `${day}T22:00:00.000Z`);
    await db("UPDATE companies SET timezone='Europe/London' WHERE id=2");
    assert.equal(iso((await guardRequest("synthetic-paris", "/guard/patrols/board")).body.session.shift_end_at),
      `${day}T22:00:00.000Z`);
    await db("UPDATE guard_sessions SET logout_time=login_time WHERE id=$1", [modern.id]);
    setTime(`${day}T14:50:00Z`);
    assert.equal(iso((await checkIn(2, "synthetic-london-new")).scheduled_shift_end_at), `${day}T23:00:00.000Z`);
  });

  await t.test("active Routine at days 364, 365 and 366 agrees in all four flows and expires at shift end", async () => {
    await db("DELETE FROM guard_sessions WHERE id<>70; UPDATE guard_sessions SET logout_time=login_time WHERE id=70");
    await db(`INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,active,start_time,interval_hours,created_at)
      VALUES (81,2,2,'recurring',true,'22:30',24,'2026-01-15 12:00'),
        (82,2,2,'recurring',false,'22:30',24,'2026-01-15 12:00'),
        (83,1,1,'recurring',true,'22:30',24,'2026-01-15 12:00'),
        (84,2,2,'recurring',true,'22:30',24,'2026-01-15 12:00')`);
    for (const date of ["2027-01-14", day, "2027-01-16"]) {
      setTime(`${date}T14:50:00Z`);
      await checkIn(2, "synthetic-2");
      setTime(`${date}T22:26:00Z`);
      const board = (await guardRequest("synthetic-2", "/guard/patrols/board")).body.patrols;
      assert.deepEqual(Array.from(board, row => Number(row.schedule_id)).sort(), [81, 84]);
      assert.equal(board[0].scheduled_at, `${date}T22:30:00.000`);
      assert.equal(board[0].status, "due_soon");
      const [site] = await dashboard(2);
      assert.equal(iso(site.next_patrol), iso(board[0].scheduled_at_utc));
      assert.equal(site.patrol_status, "due_soon");
      reminders.length = 0;
      await context.runReminders();
      assert.deepEqual(errors.splice(0), []);
      assert.deepEqual(reminders.map(row => row.scheduleId).sort(), [81, 84]);
      assert.equal((await scan(2, 83)).statusCode, 404);
      const completed = await scan(2, 81);
      assert.equal(completed.statusCode, 200);
      assert.equal(completed.body.patrol.completion_status, "completed");
      assert.equal((await scan(2, 81)).statusCode, 409);
      const other = (await guardRequest("synthetic-2", "/guard/patrols/board")).body.patrols.find(row => Number(row.schedule_id) === 84);
      assert.equal(other.status, "due_soon");
      const history = (await db(COMPLETED_PATROLS_SQL, [2, 2, null, date, date, now, "all", "all"])).rows;
      assert.equal(history.length, 1);
      assert.match(history[0].occurrence_key, /^recurring-missed-81-/);
      setTime(`${date}T23:00:00Z`);
      assert.equal((await scan(2, 84)).statusCode, 409);
      assert.equal((await guardRequest("synthetic-2", "/guard/patrols/board")).statusCode, 200);
      await context.closeExpired();
      await db("UPDATE guard_sessions SET logout_time=COALESCE(logout_time,login_time),session_token=NULL WHERE session_token='synthetic-2'");
    }
  });

  await t.test("London overnight spring/fall DST resolve to 7/9 elapsed hours and preserve patrol status", async () => {
    await db(`UPDATE sites SET shift_rules='{"shifts":[{"start":"23:00","end":"07:00"}]}' WHERE id=2;
      UPDATE patrol_schedules SET start_time='01:30' WHERE id=84`);
    for (const [start, end, hours, patrolInstant] of [
      ["2027-03-27T23:00:00Z", "2027-03-28T06:00:00Z", 7, "2027-03-28T01:30:00Z"],
      ["2027-10-30T22:00:00Z", "2027-10-31T07:00:00Z", 9, "2027-10-31T01:30:00Z"],
    ]) {
      setTime(new Date(Date.parse(start) - 10 * 60000).toISOString());
      const session = await checkIn(2, "synthetic-night");
      assert.equal(iso(session.scheduled_shift_start_at), iso(start));
      assert.equal(iso(session.scheduled_shift_end_at), iso(end));
      assert.equal((Date.parse(end) - Date.parse(start)) / 3600000, hours);
      const shiftId = 300 + hours;
      await bindCoverage(shiftId, 2, session, start.slice(0, 10) + " 23:00", end.slice(0, 10) + " 07:00");

      setTime(new Date(Date.parse(patrolInstant) - 60 * 1000).toISOString());
      const board = (await guardRequest("synthetic-night", "/guard/patrols/board")).body.patrols;
      assert.equal(iso(board[0].scheduled_at_utc), iso(patrolInstant));
      assert.equal(board[0].status, "due_soon");
      assert.equal(iso((await dashboard(2))[0].next_patrol), iso(board[0].scheduled_at_utc));
      assert.equal((await dashboard(2))[0].patrol_status, "due_soon");
      setTime(new Date(Date.parse(end) + 15 * 60000).toISOString());
      assert.equal((await guardRequest("synthetic-night", "/guard/patrols/board")).statusCode, 401);
      const [night] = (await history(2, start.slice(0, 10))).shifts;
      assert.equal(night.shift_minutes, hours * 60);
      assert.equal(night.coverage_minutes, hours * 60);
      assert.equal(night.coverage_percent, 100);
      assert.equal(night.shift_date, start.slice(0, 10));
      assert.equal(night.display_status, "completed");
      await context.closeExpired();
      await db("UPDATE guard_sessions SET session_token=NULL WHERE session_token='synthetic-night'");
    }
  });

  await t.test("selected QR identity stays exact through PostgreSQL, including overlapping Routine slots and old clients", async t => {
    const qr = "00000000-0000-4000-8000-000000000002";
    const foreignQr = "00000000-0000-4000-8000-000000000001";
    await db(`UPDATE sites SET shift_rules='{"shifts":[{"start":"15:00","end":"23:00"}]}' WHERE id=2;
      INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,active,start_time,interval_hours,created_at)
      VALUES (910,2,2,'recurring',true,'15:45',1,'2026-01-15 12:00')`);
    const open = async date => {
      setTime(date + "T14:50:00Z");
      await checkIn(2, "selection-" + date);
      setTime(date + "T17:20:00Z");
    };
    const requestScan = (date, body) => guardRequest("selection-" + date, "/patrol/scan", {
      schedule_id:910, schedule_type:"recurring", qr_token:qr, ...body,
    });
    const keyAt = (date, time) => `recurring:910:${date}T${time}:00.000000`;
    const saved = async date => (await db(`SELECT to_char(scheduled_at,'HH24:MI') AS slot FROM patrol_logs
      WHERE schedule_id=910 AND scheduled_at::date=$1::date ORDER BY scheduled_at`, [date])).rows.map(r => r.slot);

    const root = process.env.AEGIS_PATROL_GUARD_SOURCE;
    const runBrowserScan = async (date, hour, key) => {
      if (!root) return requestScan(date, { occurrence_id:key });
      const puppeteer = require("puppeteer");
      const seen = [];
      const failures = [];
      const server = http.createServer(async (req, res) => {
        try {
          const pathname = new URL(req.url, "http://synthetic.invalid").pathname;
          if (pathname === "/api/guard/patrols/board" || pathname === "/api/patrol/scan") {
            let body = "";
            for await (const chunk of req) body += chunk;
            if (pathname.endsWith("/scan")) {
              assert.equal(req.method, "POST");
              seen.push(JSON.parse(body));
            }
            const result = await guardRequest("selection-" + date, pathname.slice(4), body ? JSON.parse(body) : undefined);
            res.writeHead(result.statusCode, { "Content-Type": "application/json" });
            return res.end(JSON.stringify(result.body));
          }
          if (pathname === "/config.js") {
            res.writeHead(200, { "Content-Type": "text/javascript" });
            return res.end("window.AEGIS_CONFIG={backendBase:location.origin+'/api'};");
          }
          if (["/patrol.html", "/push.js", "/demo-guidance.js"].includes(pathname)) {
            res.writeHead(200, { "Content-Type": pathname.endsWith(".js") ? "text/javascript" : "text/html" });
            return res.end(fs.readFileSync(path.join(root, pathname.slice(1))));
          }
          res.writeHead(404);
          res.end();
        } catch (error) {
          failures.push(error.message);
          res.writeHead(500);
          res.end();
        }
      });
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      const origin = "http://127.0.0.1:" + server.address().port;
      let browser;
      try {
        browser = await puppeteer.launch({
          headless:true, executablePath:process.env.CHROMIUM_PATH || await puppeteer.executablePath(),
          args:["--no-sandbox","--disable-dev-shm-usage"],
        });
        const page = await browser.newPage();
        await page.emulateTimezone("America/New_York");
        await page.setRequestInterception(true);
        page.on("pageerror", err => failures.push(err.message));
        page.on("request", intercepted => {
          if (intercepted.url().startsWith(origin + "/")) return intercepted.continue();
          return intercepted.abort();
        });
        await page.evaluateOnNewDocument((token, qrValue) => {
          delete window.Notification;
          localStorage.setItem("aegis_guard_session", JSON.stringify({
            guard:{id:2, full_name:"Synthetic guard",access_mode:"standard"}, session:{id:2},
          }));
          localStorage.setItem("guard_session_token", token);
          Object.defineProperty(navigator, "geolocation", { value:{
            getCurrentPosition: callback => callback({ coords:{ latitude:51.5, longitude:-0.1, accuracy:4 } }),
          } });
          window.Html5Qrcode = class {
            async start(_device, _options, decode) { setTimeout(() => decode(qrValue), 10); }
            async stop() {}
            async clear() {}
          };
        }, "selection-" + date, qr);
        await page.goto(origin + "/patrol.html");
        await page.waitForFunction(() => document.querySelectorAll("#activeList article").length >= 2);
        await page.evaluate(displayHour => {
          const row = Array.from(document.querySelectorAll("#activeList article")).find(element =>
            element.textContent.includes(displayHour + ":45") && element.textContent.includes("Synthetic point 2"));
          if (!row?.querySelector("button")) throw new Error("Requested occurrence is missing from the Guard Board");
          row.querySelector("button").click();
        }, hour);
        const scannerButton = "#startScanBtn:not([disabled])";
        await page.waitForSelector(scannerButton, { visible:true });
        // Selecting a patrol starts smooth scrolling. Activate the focused
        // button through the keyboard so a moving click target cannot miss it.
        await page.focus(scannerButton);
        const recordedResponse = page.waitForResponse(r => r.url() === origin + "/api/patrol/scan");
        await page.keyboard.press("Enter");
        const response = await recordedResponse;
        const body = await response.json();
        await page.waitForFunction(() => document.querySelector("#resultBox")?.textContent.includes("Patrol Completed Successfully"));
        assert.deepEqual(seen.map(scan => scan.occurrence_id), [key]);
        assert.match(await page.$eval("#resultBox", el => el.textContent), new RegExp(hour + ":45"));
        assert.deepEqual(failures, []);
        return { statusCode:response.status(), body };
      } finally {
        await browser?.close();
        await new Promise(resolve => server.close(resolve));
      }
    };

    for (const [date, time, uiHour] of [["2027-01-17","15:45","03"], ["2027-01-18","16:45","04"]]) {
      await open(date);
      const board = (await guardRequest("selection-" + date, "/guard/patrols/board")).body.patrols
        .filter(row => Number(row.schedule_id) === 910 && row.scan_enabled);
      assert.deepEqual(Array.from(board, row => row.occurrence_id), [keyAt(date,"15:45"),keyAt(date,"16:45")]);
      const old = await requestScan(date, {});
      assert.equal(old.body.code, "PATROL_SELECTION_REQUIRED");
      assert.deepEqual(await saved(date), []);
      const mismatch = await requestScan(date, { occurrence_id:keyAt(date,time), qr_token:foreignQr });
      assert.equal(mismatch.body.code, "PATROL_QR_MISMATCH");
      assert.deepEqual(await saved(date), []);
      if (time === "16:45") {
        setTime(date + "T17:46:00Z");
        assert.equal((await requestScan(date, { occurrence_id:keyAt(date,"15:45") })).body.code, "PATROL_SCAN_WINDOW_CLOSED");
        assert.deepEqual(await saved(date), []);
        setTime(date + "T17:20:00Z");
      }
      const result = await runBrowserScan(date, uiHour, keyAt(date,time));
      assert.equal(result.statusCode, 200);
      assert.equal(result.body.occurrence_id, keyAt(date,time));
      assert.equal(result.body.scan_window.scheduled_at, date + "T" + time + ":00.000");
      assert.deepEqual(await saved(date), [time]);
      if (root) t.diagnostic("Guard Board selection " + result.body.occurrence_id +
        " → POST /api/patrol/scan 200 → PostgreSQL " + time + " → Patrol Completed Successfully");
      const duplicate = await requestScan(date, { occurrence_id:keyAt(date,time) });
      assert.equal(duplicate.body.code, "PATROL_ALREADY_COMPLETED");
      assert.deepEqual(await saved(date), [time]);
      assert.equal((await guardRequest("selection-" + date, "/guard/patrols/board")).body.patrols.some(row =>
        row.occurrence_id === keyAt(date,"17:45") && row.status === "scheduled"), true);
    }
    const raceDay = "2027-01-19";
    await open(raceDay);
    const repeated = await Promise.all([1,2].map(() => requestScan(raceDay, { occurrence_id:keyAt(raceDay,"15:45") })));
    assert.deepEqual(repeated.map(r => r.statusCode).sort(), [200,409]);
    assert.deepEqual(await saved(raceDay), ["15:45"]);

    const legacyDay = "2027-01-20";
    await open(legacyDay);
    setTime(legacyDay + "T15:43:00Z");
    assert.equal((await requestScan(legacyDay, {})).body.occurrence_id, keyAt(legacyDay,"15:45"));
    assert.deepEqual(await saved(legacyDay), ["15:45"]);
    await db(`INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,active,scheduled_date,scheduled_time)
      VALUES(911,2,2,'manual',true,'2027-01-20','15:45');
      INSERT INTO random_patrol_days(id,company_id,site_id,patrol_point_id,local_date,timezone,configured_count)
      VALUES(912,2,2,2,'2027-01-20','Europe/London',1);
      INSERT INTO random_patrol_occurrences(id,random_patrol_day_id,company_id,site_id,patrol_point_id,sequence_number,scheduled_at)
      VALUES(913,912,2,2,2,1,'2027-01-20 15:45')`);
    for (const [type, id] of [["manual",911], ["random",913]]) {
      const occurrence = type + ":" + id;
      const result = await requestScan(legacyDay, { schedule_type:type, schedule_id:id, occurrence_id:occurrence });
      assert.equal(result.statusCode, 200);
      assert.equal(result.body.occurrence_id, occurrence);
      assert.equal(Number(result.body.patrol[type==="random"?"random_occurrence_id":"schedule_id"]),id);
      assert.equal((await requestScan(legacyDay, { schedule_type:type, schedule_id:id, occurrence_id:occurrence })).body.code,
        "PATROL_ALREADY_COMPLETED");
    }
    setTime(legacyDay + "T12:50:00Z");
    await checkIn(1, "selection-foreign");
    setTime(legacyDay + "T15:43:00Z");
    const denied = await guardRequest("selection-foreign","/patrol/scan", {
      schedule_type:"recurring",schedule_id:910,occurrence_id:keyAt(legacyDay,"15:45"),qr_token:qr,
    });
    assert.equal(denied.statusCode,404);
    assert.deepEqual(await saved(legacyDay), ["15:45"]);
    t.diagnostic(root ? "Verified two actual Guard Chromium selections through the authenticated route and persisted scan rows" :
      "Direct route coverage; the Chromium selector additionally runs when the pinned Guard source is provided");
  });

});
