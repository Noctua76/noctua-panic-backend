const assert = require("node:assert/strict");
const fs = require("node:fs");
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
  const pool = new Pool({ connectionString: url.toString(), max: 1 });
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

  let now = "2027-01-15T12:50:00Z";
  const setTime = iso => { assert.ok(Number.isFinite(Date.parse(iso))); now = iso; };
  const timeSql = sql => sql.replace(/\bNOW\(\)/gi, `TIMESTAMPTZ '${now}'`);
  const query = (sql, params) => db(timeSql(sql), params);
  const errors = [];
  const reminders = [];
  const context = {
    ...shiftClock, ...recurring, ...windows, PATROL_TIMING,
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
      setTime(new Date(Date.parse(patrolInstant) - 60 * 1000).toISOString());
      const board = (await guardRequest("synthetic-night", "/guard/patrols/board")).body.patrols;
      assert.equal(iso(board[0].scheduled_at_utc), iso(patrolInstant));
      assert.equal(board[0].status, "due_soon");
      assert.equal(iso((await dashboard(2))[0].next_patrol), iso(board[0].scheduled_at_utc));
      assert.equal((await dashboard(2))[0].patrol_status, "due_soon");
      setTime(new Date(Date.parse(end) + 15 * 60000).toISOString());
      assert.equal((await guardRequest("synthetic-night", "/guard/patrols/board")).statusCode, 401);
      await context.closeExpired();
      await db("UPDATE guard_sessions SET session_token=NULL WHERE session_token='synthetic-night'");
    }
  });
});
