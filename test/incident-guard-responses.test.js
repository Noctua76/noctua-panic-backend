const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Pool } = require('pg');
const { createDashboardRbac } = require('../auth/dashboard-rbac');
const { enforceTenantContextBoundary } = require('../auth/tenant-context');
const { archivedSiteResponse } = require('../operations/site-lifecycle-policy');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8').replace(/\r\n/g, '\n');
function section(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
const logSource = section("app.post(['/incident-log'", '// ACTIVE ADMINS');
const panicSource = section("app.post('/alert'", '// Vonage delivery webhooks');
const responseSource = section('app.get(\n  "/incidents/:id/guard-responses"', 'app.get("/incidents/resolved"');
const readOnlySource = section('function blockReadOnlyMutation(', 'function createTemporaryAccessPassword(');
const reportSource = section('function formatDuration(', '// QR PATROL POINTS API');
const guard = { guard_id: 1, site_id: 1, session_id: 253, company_id: 1 };
const answers = { incident_type: 'Test incident', location: 'Main entrance', actions_taken: 'Contacted supervisor' };
function routes(pool, ai = async () => 'summary', Clock = Date, nativeRenderer = null) {
  const handlers = {}, dispatches = [], diagnostics = [];
  let aiCalls = 0, pdfHtml = '';
  const requireGuardAuth = () => {}, requireAuth = () => {};
  const sandbox = {
    INCIDENT_RULES: require("../operational-rules").INCIDENT_RULES,
    emailNotifications: {kick() {}}, // isolated harness: never invoke a live provider
    isolateIncidentNotifications: require("../notifications/email-notifications").isolateIncidentNotifications,
    process: { env: { PORT: '8080' } },
    questionnaireRuntime: { enabled:false,captureColumns:'',captureValues:'',enqueue() {} },
    app: Object.fromEntries(['get','post'].map(method => [method, (route, auth, handler) => {
      for (const endpoint of Array.isArray(route) ? route : [route]) {
        assert.equal(auth, ['/alert','/incident-log','/incident-log/guard-responses'].includes(endpoint) ? requireGuardAuth : requireAuth);
        handlers[`${method} ${endpoint}`] = handler;
      }
    }])), pool, requireGuardAuth, requireAuth, Date: Clock, archivedSiteResponse,
    ACCESS_MODE_READ_ONLY: 'read_only',
    READ_ONLY_SAFE_METHODS: new Set(['GET', 'HEAD', 'OPTIONS']),
    getRequestPath: req => req.path,
    ensureIncidentGuardResponsesTable: async () => {},
    processIncidentLog: async text => { aiCalls++; return ai(text); },
    reverseGeocode: async () => 'Test address',
    alertDispatcher: { dispatchAlertNotifications: async args => { dispatches.push(args); return { notifications: { sms: [{ phone: 'test' }], voice: [{ phone: 'test' }] } }; } },
    console: { log() {}, error: (...a) => diagnostics.push(a), warn: (...a) => diagnostics.push(a) },
    getCompanyTimezone: async () => 'Europe/Athens',
    puppeteer: nativeRenderer || { launch: async () => ({ newPage: async () => ({ setJavaScriptEnabled: async value => assert.equal(value,false), setRequestInterception: async value => assert.equal(value,true), on() {}, setContent: async html => { pdfHtml = html; }, pdf: async () => Buffer.from('%PDF-test') }), close: async () => {} }) },
    fetch: async (_url, options) => { assert.equal(options.headers.Authorization, 'Bearer test-admin'); const res = await invoke('get /incidents/:id/report', { params: { id: sandbox.reportId }, auth: { effective_company_id: 1 } }); return { json: async () => res.body }; },
  };
  vm.runInNewContext(logSource + panicSource + responseSource + reportSource + readOnlySource, sandbox);
  const rbac = createDashboardRbac({ pool });
  async function invoke(route, req) {
    const res = { statusCode: 200, headers: {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; }, setHeader(k,v) { this.headers[k] = v; }, send(body) { this.body = body; return this; } };
    req.path ||= route.split(' ')[1];
    if (route === 'post /incidents/:id/resolve') {
      req.method = 'POST';
      req.path = '/incidents/' + req.params.id + '/resolve';
      if (!req.auth) return res.status(401).json({ code: 'AUTH_SESSION_INVALID' });
      if (await enforceTenantContextBoundary(req, res, pool, req.path) ||
          sandbox.blockReadOnlyMutation(req, res, req.auth.access_mode, new Set())) return res;
      await rbac.enforceRequestPermission(req, res, () => handlers[route](req, res));
      return res;
    }
    await handlers[route](req, res); return res;
  }
  return { invoke, dispatches, diagnostics, aiCalls: () => aiCalls, pdfHtml: () => pdfHtml, sandbox };
}

test('invalid correlation is rejected before any write connection; auth remains required', async () => {
  const r = routes({ connect: async () => assert.fail('must not acquire write connection') });
  for (const body of [{ message: 'followup', incidentAnswers: answers }, { message: 'followup', incidentAnswers: answers, incidentId: 40, sessionId: 999 }]) {
    const res = await r.invoke('post /incident-log', { guard, body });
    assert.equal(res.statusCode, 400); assert.equal(res.body.code, 'INCIDENT_ASSOCIATION_REQUIRED');
  }
  assert.doesNotMatch(logSource, /ORDER BY trigger_time DESC|rows\[0\]\?\.id \|\| null/);
});

test('correlation follows existing timestamp writers without changing their conventions', () => {
  const login = section('INSERT INTO guard_sessions (', 'RETURNING *');
  assert.match(login, /NOW\(\) AT TIME ZONE 'Europe\/Athens'/);
  assert.match(panicSource, /\$4::timestamptz/);
  assert.match(logSource, /i\.trigger_time AT TIME ZONE current_setting\('TimeZone'\)/);
  assert.doesNotMatch(logSource, /c\.timezone|i\.trigger_time AT TIME ZONE 'UTC'/);
});

test('real PostgreSQL: association, atomic persistence, retries and report separation', {
  skip: !process.env.TEST_DATABASE_URL && 'TEST_DATABASE_URL is not configured',
}, async t => {
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = `incident_responses_${process.pid}_${Date.now()}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  await pool.query(`
    CREATE TABLE companies (id integer PRIMARY KEY, timezone text);
    CREATE TABLE sites (id integer PRIMARY KEY, company_id integer, name text, location text, status text DEFAULT 'active');
    CREATE TABLE guards (id integer PRIMARY KEY, full_name text, username text, site_id integer);
    CREATE TABLE guard_sessions (id integer PRIMARY KEY, guard_id integer, site_id integer, login_time timestamp, logout_time timestamp, status text DEFAULT 'online');
    CREATE TABLE incidents (id bigserial PRIMARY KEY, incident_ref text, company_id integer, guard_ref bigint, site_id integer,
      status text, priority text, trigger_time timestamp, resolved_time timestamp, auto_reset_time timestamp, ai_summary text, needs_support boolean,
      incident_latitude numeric, incident_longitude numeric, incident_accuracy integer, incident_battery_level integer,
      incident_address text, incident_location_timestamp timestamp, created_at timestamp);
    CREATE TABLE incident_guard_responses (id serial PRIMARY KEY, incident_id integer REFERENCES incidents(id), guard_id integer,
      site_id integer, session_id integer, question_key text, question_text text, answer text, created_at timestamp);
    CREATE TABLE incident_resolution_actions (id bigserial PRIMARY KEY, incident_id bigint, supervisor_notified boolean, supervisor_name text, supervisor_notes text,
      guard_contacted boolean, guard_contacted_name text, guard_notes text, residence_contacted boolean,
      residence_contacted_name text, residence_notes text, admin_notes text, approved_by text, approved_at timestamp);
    CREATE TABLE alert_events (id serial PRIMARY KEY, incident_id bigint, company_id integer, site_id integer, event_type text, source text, status text, sms_sent integer,
      sms_failed integer, voice_attempted integer, voice_status text, recipient_phone text, provider text, provider_call_uuid text, event_payload jsonb, created_at timestamp);
    INSERT INTO companies VALUES (1,'Europe/Athens'),(2,'Europe/Athens');
    INSERT INTO sites(id,company_id,name,location) VALUES (1,1,'Test Site','Athens'),(2,2,'Other Tenant','Other Site');
    INSERT INTO guards VALUES (1,'Test Guard','test_guard',1),(2,'Other Guard','other_guard',2);
    INSERT INTO guard_sessions (id,guard_id,site_id,login_time,logout_time) VALUES
      (253,1,1,(NOW() AT TIME ZONE 'Europe/Athens') - INTERVAL '1 hour',NULL),
      (254,1,1,(NOW() AT TIME ZONE 'Europe/Athens') + INTERVAL '1 hour',NULL);
  `);
  const r = routes(pool);
  const panic = async () => {
    const res = await r.invoke('post /alert', { guard, body: { source: 'aegis-link-webapp', latitude: 38, longitude: 23, accuracy: 10, battery: 90 } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body)); return Number(res.body.incident.id);
  };
  const submit = (id, extra = {}, instance = r, auth = guard) => instance.invoke('post /incident-log/guard-responses', {
    guard: auth, body: { message: 'Incident follow-up (3-question flow)', incidentId: id, sessionId: auth.session_id, incidentAnswers: answers, ...extra },
  });
  const count = async id => Number((await pool.query('SELECT count(*) FROM incident_guard_responses WHERE incident_id=$1', [id])).rows[0].count);
  let id;
  await t.test('normal panic preserves dispatch/GPS and saves exactly three responses', async () => {
    id = await panic(); const res = await submit(id);
    assert.equal(res.body.responsesSaved, true, JSON.stringify(res.body));
    assert.equal(res.body.incidentId, id); assert.equal(res.body.responseCount, 3);
    const { rows } = await pool.query('SELECT * FROM incident_guard_responses WHERE incident_id=$1 ORDER BY id', [id]);
    assert.equal(rows.length, 3); assert.ok(rows.every(row => Number(row.incident_id) === id && row.guard_id === 1 && row.session_id === 253));
    assert.deepEqual(rows.map(row => row.answer), Object.values(answers));
    assert.equal(Number(r.dispatches[0].incident_id), id); assert.equal(r.dispatches[0].companyId, 1);
    const incident = (await pool.query('SELECT * FROM incidents WHERE id=$1', [id])).rows[0];
    assert.equal(incident.priority, 'High');
    assert.equal(new Date(incident.auto_reset_time) - new Date(incident.trigger_time), 120000);
    assert.equal(incident.status, 'active'); assert.equal(Number(incident.incident_latitude), 38); assert.equal(incident.incident_address, 'Test address');
  });
  await t.test('429 and indefinitely hung AI cannot block structured persistence', async () => {
    for (const ai of [async () => { throw Object.assign(new Error('quota'), { status: 429 }); }, () => new Promise(() => {})]) {
      const next = await panic(), instance = routes(pool, ai), res = await submit(next, {}, instance);
      assert.equal(res.statusCode, 200); assert.equal(instance.aiCalls(), 0); assert.equal(await count(next), 3);
    }
  });
  await t.test('concurrent retries are idempotent and cannot overwrite evidence', async () => {
    const results = await Promise.all([submit(id), submit(id)]);
    assert.ok(results.every(x => x.body.responsesSaved === true)); assert.equal(await count(id), 3);
    assert.equal((await submit(id, { incidentAnswers: { ...answers, location: 'replacement' } })).body.code, 'GUARD_RESPONSES_CONFLICT');
    assert.equal(await count(id), 3);
  });
  await t.test('two incidents for one guard/site attach only to the explicit target', async () => {
    const intended = await panic(), newer = await panic();
    assert.equal((await submit(intended)).statusCode, 200); assert.equal(await count(intended), 3); assert.equal(await count(newer), 0);
  });
  await t.test('wrong incident, tenant, guard or session produces no orphan responses', async () => {
    assert.equal((await submit(999999)).body.code, 'INCIDENT_ASSOCIATION_INVALID');
    for (const auth of [{ ...guard, company_id: 2 }, { ...guard, guard_id: 2 }, { ...guard, session_id: 254 }])
      assert.equal((await submit(id, {}, r, auth)).body.code, 'INCIDENT_ASSOCIATION_INVALID');
    assert.equal((await submit(id, { incidentId: null })).body.code, 'INCIDENT_ASSOCIATION_REQUIRED');
    assert.equal((await submit(id, { incidentAnswers: { incident_type: 'partial' } })).body.code, 'GUARD_RESPONSES_INVALID');
    assert.equal((await pool.query('SELECT count(*) FROM incident_guard_responses WHERE incident_id IS NULL')).rows[0].count, '0');
  });
  await t.test('database failure rolls back all three responses', async () => {
    const next = await panic();
    await pool.query(`CREATE FUNCTION reject_actions() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.question_key='actions_taken' THEN RAISE EXCEPTION 'simulated failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_response BEFORE INSERT ON incident_guard_responses FOR EACH ROW EXECUTE FUNCTION reject_actions();`);
    try { assert.equal((await submit(next)).statusCode, 500); assert.equal(await count(next), 0); }
    finally { await pool.query('DROP TRIGGER fail_response ON incident_guard_responses'); }
  });
  await t.test('existing report, response reader and PDF consume exactly persisted answers', async () => {
    const req = { params: { id }, auth: { effective_company_id: 1 } };
    const res = await r.invoke('get /incidents/:id/report', req);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(Array.from(res.body.guard_responses, row => row.answer), Object.values(answers));
    const reader = await r.invoke('get /incidents/:id/guard-responses', req);
    assert.equal(reader.body.responses.length, 3);
    assert.equal((await r.invoke('get /incidents/:id/report', { ...req, auth: { effective_company_id: 2 } })).statusCode, 404);
    r.sandbox.reportId = id;
    const pdf = await r.invoke('get /incidents/:id/report/pdf', { params: { id }, headers: { authorization: 'Bearer test-admin' }, protocol: 'http', get: key => key === 'host' ? 'localhost' : null });
    assert.equal(pdf.statusCode, 200); assert.equal(pdf.headers['Content-Type'], 'application/pdf'); assert.ok(pdf.body.toString().startsWith('%PDF'));
    for (const answer of Object.values(answers)) assert.ok(r.pdfHtml().includes(answer));
  });
  await t.test('native Chromium PDF: Greek, Unicode, long answers and adversarial text with no external requests', async () => {
    const puppeteer = require('puppeteer');
    const next = await panic(); await submit(next);
    const adversarial = '<img src="https://native-canary.invalid/leak" onerror="globalThis.pwned=true"><script>globalThis.pwned=true</script>';
    const synthetic = 'Συνθετική καταγραφή — έλεγχος ελληνικών και Unicode 😀.\n'.repeat(75);
    await pool.query('UPDATE incident_guard_responses SET question_text=$2, answer=$3 WHERE incident_id=$1',[next,'Συνθετική ερώτηση '+adversarial,synthetic+adversarial]);
    const out = process.env.AEGIS_TEST_ARTIFACT_DIR || require('node:os').tmpdir();
    fs.mkdirSync(out,{recursive:true}); const requests=[]; let captured='';
    const renderer = {launch: async options => {
      const browser=await puppeteer.launch({...options,executablePath:process.env.CHROMIUM_PATH || '/usr/bin/google-chrome'});
      const newPage=browser.newPage.bind(browser);
      browser.newPage=async()=>{const page=await newPage();page.on('request',request=>requests.push(request.url()));
        const content=page.setContent.bind(page);page.setContent=async(html,opts)=>{captured=html;return content(html,opts);};
        const pdf=page.pdf.bind(page);page.pdf=async opts=>{await page.screenshot({path:path.join(out,'incident-report-native.png'),fullPage:true});return pdf(opts);};return page;};return browser;
    }};
    const native=routes(pool,undefined,Date,renderer);native.sandbox.reportId=next;
    const result=await native.invoke('get /incidents/:id/report/pdf',{params:{id:next},headers:{authorization:'Bearer test-admin'},protocol:'https',get:()=> 'attacker.invalid'});
    assert.equal(result.statusCode,200,JSON.stringify(result.body));assert.ok(Buffer.from(result.body).subarray(0,4).toString()==='%PDF');
    assert.ok(captured.includes('&lt;script&gt;'));assert.ok(!captured.includes(adversarial));assert.ok(!requests.some(url=>url.includes('native-canary.invalid')));
    fs.writeFileSync(path.join(out,'incident-report-native.pdf'),result.body);
  });
  await t.test('lost receipt can be replayed after resolution without new writes or lifecycle changes', async () => {
    const next = await panic();
    // The client loses this first receipt after the transaction has committed.
    await submit(next);
    await pool.query("UPDATE incidents SET status='resolved', resolved_time=NOW() WHERE id=$1", [next]);
    const before = (await pool.query('SELECT * FROM incident_guard_responses WHERE incident_id=$1 ORDER BY id', [next])).rows;
    assert.equal((await submit(next)).body.responsesSaved, true);
    assert.deepEqual((await pool.query('SELECT * FROM incident_guard_responses WHERE incident_id=$1 ORDER BY id', [next])).rows, before);
    assert.equal((await pool.query('SELECT status FROM incidents WHERE id=$1', [next])).rows[0].status, 'resolved');
    assert.equal((await submit(next, { incidentAnswers: { ...answers, location: 'changed' } })).body.code, 'GUARD_RESPONSES_CONFLICT');
    const empty = await panic();
    await pool.query("UPDATE incidents SET status='resolved' WHERE id=$1", [empty]);
    assert.equal((await submit(empty)).body.code, 'INCIDENT_NOT_ACCEPTING_RESPONSES');
    assert.equal(await count(empty), 0);
  });
  await t.test('legacy Guard payload is rejected without any fallback association', async () => {
    const before = Number((await pool.query('SELECT count(*) FROM incident_guard_responses')).rows[0].count);
    const res = await r.invoke('post /incident-log', { guard, body: { message: 'legacy followup', incidentAnswers: answers, sessionId: guard.session_id } });
    assert.equal(res.body.code, 'INCIDENT_ASSOCIATION_REQUIRED');
    assert.equal(Number((await pool.query('SELECT count(*) FROM incident_guard_responses')).rows[0].count), before);
  });
  await t.test('Athens storage convention is independent of company timezone, including DST', async t => {
    const cases = [
      ['Athens', 'Europe/Athens', '2026-11-24 07:55:20', '2026-11-24 06:02:17', true],
      ['New York company', 'America/New_York', '2026-11-24 07:55:20', '2026-11-24 06:02:17', true],
      ['Tokyo company', 'Asia/Tokyo', '2026-11-24 07:55:20', '2026-11-24 06:02:17', true],
      ['spring-forward crossing', 'America/New_York', '2026-03-29 02:50:00', '2026-03-29 01:10:00', true],
      ['fall-back crossing', 'Asia/Tokyo', '2026-10-25 02:50:00', '2026-10-25 01:10:00', true],
      ['after fall-back', 'Europe/Athens', '2026-10-25 04:10:00', '2026-10-25 02:30:00', true],
      ['ambiguous fall-back login', 'Europe/Athens', '2026-10-25 03:15:00', '2026-10-25 01:30:00', false],
      ['nonexistent spring login', 'Europe/Athens', '2026-03-29 03:15:00', '2026-03-29 01:30:00', false],
      ['incident predates this session', 'America/New_York', '2026-11-24 08:10:00', '2026-11-24 06:02:17', false],
    ];
    for (const [label, timezone, login, at, valid] of cases) await t.test(label, async () => {
      await pool.query('UPDATE companies SET timezone=$1 WHERE id=1', [timezone]);
      await pool.query('INSERT INTO guard_sessions(id,guard_id,site_id,login_time) VALUES(1001,77,1,$1)', [login]);
      const inserted = await pool.query("INSERT INTO incidents(incident_ref,company_id,guard_ref,site_id,status,trigger_time) VALUES('timezone-fixture',1,77,1,'active',$1) RETURNING id", [at]);
      const target = Number(inserted.rows[0].id);
      try {
        const res = await submit(target, {}, r, { ...guard, guard_id: 77, session_id: 1001 });
        assert.equal(res.statusCode, valid ? 200 : 409, JSON.stringify(res.body));
        assert.equal(await count(target), valid ? 3 : 0);
      } finally {
        await pool.query('DELETE FROM guard_sessions WHERE id=1001');
        await pool.query("UPDATE companies SET timezone='Europe/Athens' WHERE id=1");
      }
    });
  });
  await t.test('actual panic writes use DB TimeZone while login and explicit logout remain Athens-local', async t => {
    const cases = [
      ['UTC', 'UTC', '2026-11-24T06:02:17Z', '2026-11-24 07:55:20', true],
      ['Athens DB / New York company', 'Europe/Athens', '2026-11-24T06:02:17Z', '2026-11-24 07:55:20', true],
      ['New York DB / Tokyo company', 'America/New_York', '2026-11-24T06:02:17Z', '2026-11-24 07:55:20', true],
      ['Tokyo DB', 'Asia/Tokyo', '2026-11-24T06:02:17Z', '2026-11-24 07:55:20', true],
      ['New York spring-forward', 'America/New_York', '2026-03-08T07:10:00Z', '2026-03-08 08:00:00', true],
      ['New York repeated incident hour / first occurrence', 'America/New_York', '2026-11-01T05:30:00Z', '2026-11-01 06:00:00', false],
      ['New York repeated incident hour / second occurrence', 'America/New_York', '2026-11-01T06:30:00Z', '2026-11-01 06:00:00', false],
      ['Athens repeated incident hour', 'Europe/Athens', '2026-10-25T01:30:00Z', '2026-10-25 02:30:00', false],
    ];
    for (const [label, dbTimezone, instant, login, valid] of cases) await t.test(label, async () => {
      const zoned = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema} -c TimeZone=${dbTimezone}` });
      class Clock extends Date {
        constructor(...args) { super(...(args.length ? args : [instant])); }
        static now() { return new Date(instant).getTime(); }
      }
      const instance = routes(zoned, async () => assert.fail('AI must not gate persistence'), Clock);
      const auth = { ...guard, guard_id: 77, session_id: 1001 };
      try {
        assert.equal((await zoned.query('SHOW TimeZone')).rows[0].TimeZone, dbTimezone);
        await zoned.query("UPDATE companies SET timezone='Asia/Tokyo' WHERE id=1");
        await zoned.query('INSERT INTO guard_sessions(id,guard_id,site_id,login_time) VALUES(1001,77,1,$1)', [login]);
        const activated = await instance.invoke('post /alert', { guard: auth, body: { source: 'isolated-regression' } });
        assert.equal(activated.statusCode, 200, JSON.stringify(activated.body));
        const target = Number(activated.body.incident.id);
        const written = (await zoned.query("SELECT trigger_time = ($2::timestamptz AT TIME ZONE current_setting('TimeZone')) AS follows_writer FROM incidents WHERE id=$1", [target, instant])).rows[0];
        assert.equal(written.follows_writer, true);
        const res = await submit(target, {}, instance, auth);
        assert.equal(res.statusCode, valid ? 200 : 409, JSON.stringify(res.body));
        assert.equal(await count(target), valid ? 3 : 0);
        if (valid) {
          const wrongSession = { ...auth, session_id: 1003 };
          await zoned.query("INSERT INTO guard_sessions(id,guard_id,site_id,login_time) VALUES(1003,77,1,($1::timestamptz AT TIME ZONE 'Europe/Athens') + INTERVAL '1 hour')", [instant]);
          assert.equal((await submit(target, {}, instance, wrongSession)).body.code, 'INCIDENT_ASSOCIATION_INVALID');
        }
      } finally {
        await zoned.query('DELETE FROM guard_sessions WHERE id IN (1001,1002,1003)');
        await zoned.query("UPDATE companies SET timezone='Europe/Athens' WHERE id=1");
        await zoned.end();
      }
    });
    for (const dbTimezone of ['Europe/Athens', 'America/New_York']) await t.test(`${dbTimezone}: NOW() closure cannot be mistaken for Athens logout`, async () => {
      const zoned = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema} -c TimeZone=${dbTimezone}` });
      const instance = routes(zoned);
      const auth = { ...guard, guard_id: 77, session_id: 1001 };
      try {
        await zoned.query("INSERT INTO guard_sessions(id,guard_id,site_id,login_time) VALUES(1001,77,1,'2026-11-24 07:55')");
        await zoned.query("INSERT INTO guard_sessions(id,guard_id,site_id,login_time,logout_time,status) VALUES(1002,77,1,'2026-11-24 06:00',$1::timestamptz,'auto_closed')", ['2026-11-24T05:54:00Z']);
        const target = Number((await zoned.query("INSERT INTO incidents(company_id,guard_ref,site_id,status,trigger_time) VALUES(1,77,1,'active',$1::timestamptz) RETURNING id", ['2026-11-24T06:02:17Z'])).rows[0].id);
        assert.equal((await submit(target, {}, instance, auth)).statusCode, 200);
        await zoned.query("UPDATE guard_sessions SET logout_time=$1::timestamptz WHERE id=1002", ['2026-11-24T06:10:00Z']);
        assert.equal((await submit(target, {}, instance, auth)).body.code, 'INCIDENT_ASSOCIATION_INVALID');
        await zoned.query("UPDATE guard_sessions SET logout_time='2026-11-24 07:54',status='logged_out' WHERE id=1002");
        assert.equal((await submit(target, {}, instance, auth)).statusCode, 200);
      } finally { await zoned.query('DELETE FROM guard_sessions WHERE id IN (1001,1002)'); await zoned.end(); }
    });
  });
  await t.test('another session cannot claim the incident, including overlaps and closure conventions', async t => {
    for (const [label, otherLogin, otherLogout, status, valid] of [
      ['overlapping active session', '2026-11-24 05:50', null, 'online', false],
      ['prior auto-closed session UTC end', '2026-11-24 05:00', '2026-11-24 03:58', 'auto_closed', true],
      ['prior explicit logout Athens end', '2026-11-24 05:00', '2026-11-24 05:58', 'logged_out', true],
      ['other session still owned the incident instant', '2026-11-24 05:00', '2026-11-24 06:10', 'logged_out', false],
    ]) await t.test(label, async () => {
      await pool.query("INSERT INTO guard_sessions(id,guard_id,site_id,login_time) VALUES(1001,77,1,'2026-11-24 05:59')");
      await pool.query('INSERT INTO guard_sessions(id,guard_id,site_id,login_time,logout_time,status) VALUES(1002,77,1,$1,$2,$3)', [otherLogin,otherLogout,status]);
      const target = Number((await pool.query("INSERT INTO incidents(company_id,guard_ref,site_id,status,trigger_time) VALUES(1,77,1,'active','2026-11-24 04:00') RETURNING id")).rows[0].id);
      try { const res=await submit(target, {}, r, { ...guard,guard_id:77,session_id:1001 }); assert.equal(res.statusCode,valid?200:409,JSON.stringify(res.body)); }
      finally { await pool.query('DELETE FROM guard_sessions WHERE id IN(1001,1002)'); }
    });
  });
  const supervisor = { effective_company_id: 1, username: 'test.supervisor', permissions: ['incidents.manage'] };
  const investigation = { guard_notes: 'Independent investigation note', supervisor_notes: 'Supervisor',
    residence_notes: 'Residence', admin_notes: 'Admin', approved_by: 'UNTRUSTED-PAYLOAD-NAME' };
  const resolveIncident = (target, auth = supervisor, body = investigation) =>
    r.invoke('post /incidents/:id/resolve', { params: { id: target }, auth, body });
  const actionsFor = async target => (await pool.query(
    'SELECT * FROM incident_resolution_actions WHERE incident_id=$1 ORDER BY id', [target])).rows;
  const outcomeFor = async target => (await pool.query(
    'SELECT status, resolved_time FROM incidents WHERE id=$1', [target])).rows[0];

  await t.test('resolution keeps structured Guard Responses intact and takes approval from the session', async () => {
    const before = (await pool.query('SELECT * FROM incident_guard_responses WHERE incident_id=$1 ORDER BY id', [id])).rows;
    const receipt = await resolveIncident(id);
    assert.equal(receipt.statusCode, 200);
    assert.equal(receipt.body.incident_id, id);
    assert.deepEqual((await pool.query('SELECT * FROM incident_guard_responses WHERE incident_id=$1 ORDER BY id', [id])).rows, before);
    const res = await r.invoke('get /incidents/:id/report', { params: { id }, auth: { effective_company_id: 1 } });
    assert.equal(res.body.investigation.guard_notes, investigation.guard_notes);
    assert.equal((await actionsFor(id))[0].approved_by, supervisor.username);
    assert.deepEqual(Array.from(res.body.guard_responses, row => row.answer), Object.values(answers));
  });

  await t.test('only authorized operational actors in the incident tenant can resolve', async () => {
    const target = await panic();
    assert.equal((await r.invoke('post /incidents/:id/resolve', { params: { id: target } })).statusCode, 401);
    for (const [auth, code] of [
      [{ ...supervisor, permissions: ['incidents.view'] }, 'PERMISSION_DENIED'],
      [{ ...supervisor, access_mode: 'read_only' }, 'READ_ONLY_ACCESS'],
      [{ ...supervisor, tenant_context_active: true, tenant_context_can_mutate: false }, 'TENANT_CONTEXT_READ_ONLY'],
    ]) {
      const response = await resolveIncident(target, auth);
      assert.equal(response.statusCode, 403);
      assert.equal(response.body.code, code);
    }
    assert.equal((await resolveIncident(target, { ...supervisor, effective_company_id: 2 })).statusCode, 404);
    const archived = (await pool.query(
      "INSERT INTO incidents (company_id, site_id, status) VALUES (2,2,'in_progress') RETURNING id")).rows[0].id;
    await pool.query("UPDATE sites SET status='archived' WHERE id=2");
    try {
      assert.equal((await resolveIncident(archived, { ...supervisor, effective_company_id: 2 })).body.code, 'SITE_ARCHIVED');
      assert.equal((await actionsFor(archived)).length, 0);
    } finally { await pool.query("UPDATE sites SET status='active' WHERE id=2"); }
    assert.equal((await actionsFor(target)).length, 0);
    assert.equal((await outcomeFor(target)).status, 'active');
  });

  await t.test('concurrent resolution preserves the winning action and exact retries reuse its receipt', async () => {
    const target = await panic();
    const contenders = [
      { auth: supervisor, body: investigation },
      { auth: { ...supervisor, username: 'second.supervisor' }, body: { ...investigation, admin_notes: 'Another supervisor' } },
    ];
    const responses = await Promise.all(contenders.map(({auth, body}) => resolveIncident(target, auth, body)));
    assert.deepEqual(responses.map(res => res.statusCode).sort(), [200, 409]);
    assert.equal(responses.find(res => res.statusCode === 409).body.code, 'INCIDENT_ALREADY_RESOLVED');
    const winner = contenders[responses.findIndex(res => res.statusCode === 200)];
    const outcome = await outcomeFor(target);
    const actions = await actionsFor(target);
    assert.equal(outcome.status, 'resolved');
    assert.equal(actions.length, 1);
    assert.equal(actions[0].approved_by, winner.auth.username);
    assert.equal(actions[0].admin_notes, winner.body.admin_notes);
    const retries = await Promise.all([
      resolveIncident(target, winner.auth, winner.body),
      resolveIncident(target, winner.auth, winner.body),
    ]);
    assert.ok(retries.every(res => res.statusCode === 200 && res.body.already_applied));
    assert.equal((await resolveIncident(target, winner.auth, { ...winner.body, admin_notes: 'Changed draft' })).statusCode, 409);
    assert.deepEqual(await actionsFor(target), actions);
    assert.deepEqual(await outcomeFor(target), outcome);
  });

  await t.test('failed state transition rolls back the new history row and can be retried', async () => {
    const target = await panic();
    await pool.query(`
      CREATE FUNCTION reject_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic transition failure'; END $$;
      CREATE TRIGGER reject_resolution BEFORE UPDATE OF status ON incidents
        FOR EACH ROW WHEN (NEW.status = 'resolved') EXECUTE FUNCTION reject_resolution();
    `);
    try {
      assert.equal((await resolveIncident(target)).statusCode, 500);
      assert.equal((await outcomeFor(target)).status, 'active');
      assert.equal((await actionsFor(target)).length, 0);
    } finally { await pool.query('DROP TRIGGER reject_resolution ON incidents; DROP FUNCTION reject_resolution()'); }
    assert.equal((await resolveIncident(target)).statusCode, 200);
    assert.equal((await outcomeFor(target)).status, 'resolved');
    assert.equal((await actionsFor(target)).length, 1);
  });
});


test('alert processing failures disclose neither request content nor raw driver diagnostics',async()=>{
 const secret='SYNTHETIC_PRIVATE_ALERT_CANARY';
 const r=routes({query:async()=>{throw Object.assign(new Error(secret),{code:'SYNTHETIC-'+secret});}});
 const response=await r.invoke('post /alert',{guard,body:{message:secret},headers:{}});
 assert.equal(response.statusCode,500);assert.equal(response.body.code,'ALERT_PROCESSING_FAILED');
 assert.ok(!JSON.stringify(response.body).includes(secret));assert.ok(!JSON.stringify(r.diagnostics).includes(secret));
 assert.doesNotMatch(panicSource,/console\.log\([^\n]*(?:req\.body|alertTime)/);
});
