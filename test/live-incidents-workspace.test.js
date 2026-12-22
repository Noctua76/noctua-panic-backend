const test = require('node:test');
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
const {Pool} = require('pg');
const {effectiveCompany, parseIncidentPage, readOpenWorkspace, readIncidentHistory, readIncidentDetail} = require('../operations/live-incidents');
const {readOpenIncidentCounts} = require('../incident-attention-counts');
const {routePermission} = require('../auth/dashboard-rbac');

test('workspace filter validation and existing route permissions', async () => {
  for (const query of [
    {workspace:'resolved'}, {site_id:'0'}, {site_id:['1','2']}, {limit:'51'}, {limit:'1e2'},
    {offset:'-1'}, {offset:'99999999999999'}, {search:'A'.repeat(121)},
    {search:{x:'A'}}, {date:'2026-03-08'}, {focused_incident_id:'9007199254740992'},
  ]) assert.throws(() => parseIncidentPage(query), {status:400});
  assert.throws(() => parseIncidentPage({date:'2026-02-30'}, true), {status:400});
  for (const id of [null, 'undefined', 0, '0', false, {}]) assert.throws(() => effectiveCompany(id), {status:403});
  assert.equal(routePermission('GET','/incidents/history'), 'incidents.view');
  assert.equal(routePermission('GET','/incidents/site-monitoring'), 'incidents.view');
  assert.equal(routePermission('POST','/incidents/31/resolve'), 'incidents.manage');
  assert.equal(routePermission('GET','/incidents/31/report/pdf'), 'exports.view');
  assert.equal(routePermission('GET','/event-logs'), 'audit_logs.view');
});

test('PostgreSQL: workspace exact scope, same-site queue, stable pages, channels and civil-date history', {
  skip: !process.env.TEST_DATABASE_URL && 'TEST_DATABASE_URL is not configured',
}, async t => {
  const pool = new Pool({connectionString:process.env.TEST_DATABASE_URL});
  const conn = await pool.connect();
  const schema = 'li_' + randomBytes(8).toString('hex');
  try {
    await conn.query('BEGIN');
    await conn.query(`CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema}; SET LOCAL TIME ZONE 'UTC'`);
    await conn.query(`
      CREATE TABLE companies(id int PRIMARY KEY, timezone text);
      CREATE TABLE sites(id int PRIMARY KEY,company_id int,name text,location text,status text);
      CREATE TABLE guards(id int PRIMARY KEY,site_id int,full_name text,username text);
      CREATE TABLE incidents(id bigint PRIMARY KEY, incident_ref text, company_id int, site_id int, guard_ref int, status text,
        priority text, trigger_time timestamp, resolved_time timestamp, incident_latitude numeric, incident_longitude numeric,
        incident_accuracy int, incident_battery_level int, incident_address text, incident_location_timestamp timestamp,
        ai_summary text, needs_support boolean);
      CREATE TABLE alert_events(id serial, incident_id bigint, company_id int, site_id int, event_type text,status text,
        sms_sent int,sms_failed int,sms_submitted int,voice_submitted int,voice_failed int,
        provider_call_uuid text,created_at timestamp DEFAULT now());
      CREATE TABLE incident_resolution_actions(id serial, incident_id bigint, supervisor_name text, supervisor_notified bool,
        supervisor_notes text, guard_contacted bool,guard_contacted_name text,guard_notes text,residence_contacted bool,
        residence_contacted_name text,residence_notes text,admin_notes text,approved_by text,approved_at timestamp);
      INSERT INTO companies VALUES (1,'Europe/Athens'), (2,'America/New_York');
      INSERT INTO sites VALUES (101,1,'Same Name','A','active'),(102,1,'Same Name','A2','inactive'),
        (103,1,'Archive','A3','archived'),(201,2,'Same Name','B','active');
      INSERT INTO guards VALUES (1001,102,'Recorded Guard','recorded'),(1002,101,'Current Guard','current'),(2001,201,'Foreign Guard','foreign');
      INSERT INTO incidents(id,incident_ref,company_id,site_id,guard_ref,status,priority,trigger_time,incident_battery_level)
        VALUES (11,'SYN-11',1,101,1001,'active','High','2026-12-17 10:00',0),
        (12,'SYN-12',1,101,2001,'active','High','2026-12-17 10:00',NULL),
        (13,'SYN-13',1,101,NULL,'in_progress','High','2026-12-17 09:00',NULL),
        (14,'SYN-14',1,102,1002,'in_progress','Low','2026-12-17 10:00',NULL),
        (15,'SYN-15',NULL,102,NULL,'in_progress','Normal','2026-12-17 08:00',NULL),
        (16,'ARCHIVED-OPEN',1,103,1001,'active','High','2026-12-17 10:05',NULL),
        (17,'COMPANY-MISMATCH',2,101,NULL,'active','High','2026-12-17 10:10',NULL),
        (21,'OTHER-ACTIVE',2,201,2001,'active','High','2026-12-17 10:00',NULL);
      INSERT INTO alert_events(incident_id,company_id,site_id,event_type,status,sms_sent,sms_failed,voice_submitted)
        VALUES (11,1,101,'WEBAPP_ALERT','completed',1,0,1),
          (11,1,101,'VOICE_WEBHOOK','answered',0,0,0),
          (11,2,201,'VOICE_WEBHOOK','completed',0,0,0);
      INSERT INTO incidents(id,incident_ref,company_id,site_id,status,priority,trigger_time,resolved_time)
        SELECT n, 'HISTORY-' || n, 1, CASE WHEN n = 30 THEN 103 ELSE 101 END, 'resolved','High',
          '2026-06-03 15:00'::timestamp + n * interval '1 minute', '2026-06-03 16:00'::timestamp + n * interval '1 minute'
        FROM generate_series(30,45) n;
      INSERT INTO incidents(id,incident_ref,company_id,site_id,status,resolved_time)
        VALUES (60,'ATHENS-PREVIOUS',1,101,'resolved','2026-10-24 20:59:59'),
        (61,'ATHENS-FIRST',1,101,'resolved','2026-10-24 21:00:00'),
        (62,'ATHENS-LAST',1,102,'resolved','2026-10-25 21:59:59'),
        (63,'ATHENS-NEXT',1,102,'resolved','2026-10-25 22:00:00'),
        (70,'NY-PREVIOUS',2,201,'resolved','2026-03-08 04:59:59'),
        (71,'NY-FIRST',2,201,'resolved','2026-03-08 05:00:00'),
        (72,'NY-LAST',2,201,'resolved','2026-03-09 03:59:59'),
        (73,'NY-NEXT',2,201,'resolved','2026-03-09 04:00:00');
      INSERT INTO incident_resolution_actions(incident_id,admin_notes,approved_by,approved_at)
        VALUES (30,'Synthetic record','synthetic.approver','2026-06-03 17:05');
    `);
    const open = (company, query = {}) => readOpenWorkspace(conn, company, parseIncidentPage(query));
    const history = (company, query = {}) => readIncidentHistory(conn, company, parseIncidentPage(query, true));
    const first = await open(1, {limit:'2'});
    assert.deepEqual(first.counts, {active:2,in_progress:3});
    assert.deepEqual(first.counts, await readOpenIncidentCounts(conn, 1));
    assert.deepEqual(first.items.map(item => item.id), ['12','11']);
    assert.deepEqual(first.site_counts, {'101':3,'102':2});
    assert.equal(first.items[0].guard_name, null);
    assert.equal(first.items[1].guard_name, 'Recorded Guard');
    assert.equal(first.items[1].battery, 0);
    assert.equal(first.items[1].sms, 'Sent');
    assert.equal(first.items[1].voice, 'Answered');
    assert.equal(first.next, 2);
    const second = await open(1, {limit:'2', offset:String(first.next)});
    const third = await open(1, {limit:'2', offset:String(second.next)});
    assert.deepEqual([...first.items,...second.items,...third.items].map(row=>row.id), ['12','11','13','15','14']);
    assert.deepEqual((await open(2)).items.map(row=>row.id), ['21']);
    assert.equal((await open(2, {site_id:'101'})).total, 0);
    assert.equal((await open(1, {search:'SYN-14', limit:'1'})).items[0].id, '14');
    assert.equal((await open(1, {site_id:'102', workspace:'in_progress'})).total, 2);
    assert.equal((await readIncidentDetail(conn, 1, '14')).site_id, 102);
    for (const id of ['16','17','21']) assert.equal(await readIncidentDetail(conn, 1, id), null);
    await t.test('terminal webhook supersedes ringing for the same call on the queue and detail', async () => {
      await conn.query(`
        INSERT INTO alert_events(incident_id,company_id,site_id,provider_call_uuid,event_type,status,created_at)
        VALUES
          (12,1,101,'unanswered-call','VOICE_CALL_SUBMITTED','submitted','2026-12-17 10:00:00'),
          (12,1,101,'unanswered-call','VOICE_WEBHOOK','ringing','2026-12-17 10:00:01'),
          (12,1,101,'unanswered-call','VOICE_WEBHOOK','unanswered','2026-12-17 10:00:02'),
          (12,1,101,'unanswered-call','VOICE_WEBHOOK','ringing','2026-12-17 10:00:03'),
          (12,2,201,'unanswered-call','VOICE_WEBHOOK','completed','2026-12-17 10:00:04'),
          (13,1,101,'busy-call','VOICE_WEBHOOK','ringing','2026-12-17 10:00:00'),
          (13,1,101,'busy-call','VOICE_WEBHOOK','BUSY','2026-12-17 10:00:01'),
          (14,1,102,'failed-call','VOICE_WEBHOOK','ringing','2026-12-17 10:00:00'),
          (14,1,102,'failed-call','VOICE_WEBHOOK','failed','2026-12-17 10:00:01'),
          (15,1,102,'successful-call','VOICE_WEBHOOK','ringing','2026-12-17 10:00:00'),
          (15,1,102,'successful-call','VOICE_WEBHOOK','answered','2026-12-17 10:00:01'),
          (15,1,102,'successful-call','VOICE_WEBHOOK','completed','2026-12-17 10:00:02')
      `);
      async function expectOutcome(id, expected) {
        const result = await open(1, {search:'SYN-' + id});
        assert.equal(result.items.length, 1);
        assert.equal(result.items[0].voice, expected);
        assert.equal((await readIncidentDetail(conn, 1, id)).voice, expected);
      }
      await expectOutcome('12', 'Unanswered');
      await expectOutcome('13', 'Busy');
      await expectOutcome('14', 'Failed');
      await expectOutcome('15', 'Completed');

      await conn.query(`
        INSERT INTO alert_events(incident_id,company_id,site_id,provider_call_uuid,event_type,status,created_at)
        VALUES
          (15,1,102,'second-recipient','VOICE_WEBHOOK','ringing','2026-12-17 10:00:03'),
          (15,1,102,'second-recipient','VOICE_WEBHOOK','busy','2026-12-17 10:00:04'),
          (15,1,102,'third-recipient','VOICE_WEBHOOK','ringing','2026-12-17 10:00:05'),
          (15,1,102,NULL,'VOICE_CALL_FAILED','failed','2026-12-17 10:00:06')
      `);
      await expectOutcome('15', 'Completed · Busy · Failed · Ringing');
      await conn.query(`
        INSERT INTO alert_events(incident_id,company_id,site_id,provider_call_uuid,event_type,status,created_at)
        VALUES (15,1,102,'third-recipient','VOICE_WEBHOOK','completed','2026-12-17 10:00:07')
      `);
      await expectOutcome('15', 'Completed · Busy · Failed');
    });
    assert.equal((await history(1, {search:'HISTORY-30', limit:'1'})).items[0].id, '30');
    assert.equal((await readIncidentDetail(conn, 1, '30')).resolution.admin_notes, 'Synthetic record');
    assert.ok((await history(1)).total > 10);
    assert.deepEqual((await history(1, {date:'2026-10-25'})).items.map(row=>row.id), ['62','61']);
    assert.deepEqual((await history(1, {date:'2026-10-25',site_id:'101'})).items.map(row=>row.id), ['61']);
    assert.deepEqual((await history(1, {date:'2026-10-25',site_id:'102'})).items.map(row=>row.id), ['62']);
    assert.deepEqual((await history(2, {date:'2026-03-08'})).items.map(row=>row.id), ['72','71']);
    await conn.query("SET LOCAL TIME ZONE 'Asia/Tokyo'; UPDATE incidents SET resolved_time=resolved_time + interval '9 hours' WHERE id >= 60");
    assert.deepEqual((await history(2, {date:'2026-03-08'})).items.map(row=>row.id), ['72','71']);
  } finally {
    await conn.query('ROLLBACK');
    conn.release();
    await pool.end();
  }
});

test('actual opt-in route uses the verified tenant and preserves the legacy response', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
  const routes = new Map(), calls = [];
  const first = source.indexOf('async function sendIncidentWorkspace');
  const monitoring = source.indexOf('app.get("/incidents/site-monitoring"');
  const last = source.indexOf('app.get(', monitoring + 8);
  const historyStart = source.indexOf('app.get("/incidents/history"');
  const historyEnd = source.indexOf('app.get(', historyStart + 8);
  const app = {get:(route, auth, handler) => routes.set(route, handler)};
  const pool = {query:async(sql, params) => {calls.push({sql,params});return {rows:[]};}};
  const row = {items:[],total:0,counts:{active:0,in_progress:0},timezone:'Europe/Athens'};
  const context = {app, requireAuth() {}, pool, effectiveCompany, parseIncidentPage,
    readOpenIncidentCounts:async() => row.counts,
    readIncidentSnapshot:async(_pool, raw, options) => {
      const company = effectiveCompany(raw);
      calls.push({company,options});
      return {...row,focus:null};
    },
    console};
  vm.runInNewContext(source.slice(first,last) + source.slice(historyStart,historyEnd), context);
  async function get(path, query, company = 2) {
    const result = {statusCode:200, headers:{}};
    const res = {
      set(key,value){result.headers[key]=value;return res;},
      status(code){result.statusCode=code;return res;},
      json(value){result.body=value;return res;},
    };
    await routes.get(path)({query,auth:{effective_company_id:company}},res);
    return result;
  }
  const route = '/incidents/site-monitoring';
  const legacy = await get(route,{});
  assert.equal(legacy.body.status,'ok');
  assert.equal(legacy.body.workspace,undefined);
  assert.equal(legacy.body.cards.length,0);
  calls.length=0;
  const modern=await get(route,{workspace:'active',company_id:'1',focused_incident_id:'44'});
  assert.equal(modern.statusCode,200);
  assert.match(modern.headers['Cache-Control'],/private, no-store/);
  assert.equal(modern.body.workspace.focus,null);
  assert.deepEqual(calls.map(call=>call.company),[2]);
  assert.equal(calls[0].options.focus,'44');
  const dedicated=await get('/incidents/workspace',{workspace:'active',company_id:'1',focused_incident_id:'44'});
  assert.deepEqual(dedicated.body,modern.body);
  assert.equal(calls.at(-1).company,2);
  assert.equal(routePermission('GET','/incidents/workspace'),'incidents.view');
  assert.equal((await get(route,{workspace:'invalid'})).statusCode,400);
  assert.equal((await get(route,{workspace:'open'},null)).statusCode,403);
  const historical=await get('/incidents/history',{company_id:'1',date:'2026-03-08',site_id:'301'});
  assert.equal(historical.statusCode,200);
  assert.equal(calls.at(-1).company,2);
  assert.equal(calls.at(-1).options.site,301);
  assert.equal(calls.at(-1).options.date,'2026-03-08');
});
