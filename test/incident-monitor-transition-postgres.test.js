const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {runInNewContext} = require('node:vm');
const {setTimeout: delay} = require('node:timers/promises');
const {Pool} = require('pg');
const {createGuardOperationalService, MONITOR_MS} = require('../operations/guard-operational');
const {advanceDueIncidents} = require('../operations/incident-transitions');
const {parseIncidentPage, readIncidentSnapshot} = require('../operations/live-incidents');
const {createDashboardRbac} = require('../auth/dashboard-rbac');
const {createEmailNotificationService} = require('../notifications/email-notifications');
const {runMigrations} = require('../database/run-migrations');

const url = process.env.TEST_DATABASE_URL;
const root = path.join(__dirname, '..');

test('incident lifecycle with the real monitor interval, two processes and no Dashboard', {
  skip: !url && 'isolated PostgreSQL required', timeout: 155000,
}, async () => {
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(new URL(url).hostname));
  const admin = new Pool({connectionString: url});
  const name = 'incident_monitor_' + process.pid + '_' + Date.now();
  await admin.query('CREATE DATABASE ' + name + ' TEMPLATE template0');
  const local = new URL(url);
  local.pathname = '/' + name;
  // A non-UTC pool verifies legacy incident deadlines keep their wall-clock semantics
  // even though the rest of the operational monitor runs with a UTC session.
  const options = '-c timezone=Europe/Athens';
  const pool = new Pool({connectionString: local.toString(), options, max: 8});
  const errors = [];
  const monitor = createGuardOperationalService({pool, logger: {error: (...args) => errors.push(args)}});
  const deliveries = [];
  const email = createEmailNotificationService({pool,env:{POSTMARK_SERVER_TOKEN:'SYNTHETIC'},
    fetchImpl:async (_url, request)=>{
      deliveries.push(JSON.parse(request.body));
      return {ok:true,status:200,json:async()=>({ErrorCode:0,MessageID:'synthetic-mail'})};
    },logger:{error:(...args)=>errors.push(args)}});
  let replica;
  let replicaExit;
  try {
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query(fs.readFileSync(path.join(__dirname,'fixtures/guard-operational-production-schema.sql'), 'utf8'));
    await pool.query("SET search_path=public;SET check_function_bodies=on;SET timezone='Europe/Athens'");
    const migrations = [...fs.readFileSync(path.join(root,'database/run-migrations.js'),'utf8').matchAll(/"(2026-[^"]+\.sql)"/g)].map(m=>m[1]);
    const guardMigration = migrations.indexOf('2026-12-05-guard-operational-intelligence.sql');
    assert.ok(guardMigration >= 0);
    for (const migration of migrations.slice(0, guardMigration)) {
      await pool.query('INSERT INTO schema_migrations(name) VALUES($1)',[migration]);
    }
    await runMigrations(pool);
    await pool.query(`
      INSERT INTO companies(id,name,site_prefix,timezone) VALUES (1,'Synthetic Demo','SYN','Europe/Athens'),(2,'Other tenant','TWO','Europe/Athens');
      INSERT INTO sites(id,company_id,name,site_number,site_code) VALUES (1,1,'Same site name',1,'SYN-001'),(2,2,'Same site name',1,'TWO-001');
      INSERT INTO guards(id,full_name,username,site_id) VALUES(1,'Synthetic guard','fixture-guard',1);
      INSERT INTO users(id,full_name,username,password_hash,company_id,role,status,access_mode,email)
        VALUES(1,'Fixture supervisor','fixture-admin','SYNTHETIC',1,'supervisor','active','standard','fixture@example.invalid');
    `);

    const childScript = `
      const {Pool} = require('pg');
      const {createGuardOperationalService} = require('./operations/guard-operational');
      const pool = new Pool({connectionString:process.env.INCIDENT_FIXTURE_URL,options:'-c timezone=Europe/Athens'});
      const monitor = createGuardOperationalService({pool,logger:{error:(...a)=>console.error(JSON.stringify(a))}});
      process.on('message',async message=>{if(message==='stop'){monitor.stop();await pool.end();process.disconnect();}});
      monitor.start();
      process.send('started');
    `;
    replica = spawn(process.execPath, ['-e', childScript], {
      cwd:root,env:{...process.env,INCIDENT_FIXTURE_URL:local.toString()},stdio:['ignore','ignore','pipe','ipc'],
    });
    replicaExit=once(replica,'exit');
    replica.stderr.on('data', chunk => errors.push(chunk.toString()));
    assert.equal((await once(replica,'message'))[0], 'started');
    monitor.start();

    const target = (await pool.query(`
      INSERT INTO incidents(incident_ref,company_id,site_id,guard_ref,status,trigger_time,auto_reset_time,priority,ai_summary)
      VALUES ('SYN-TIMER',1,1,1,'active',LOCALTIMESTAMP - INTERVAL '115 seconds',
        LOCALTIMESTAMP + INTERVAL '5 seconds','High','Panic alert triggered from web app.')
      RETURNING id, auto_reset_time AT TIME ZONE current_setting('TimeZone') AS due_at
    `)).rows[0];
    const current = async () => (await pool.query('SELECT status, resolved_time FROM incidents WHERE id=$1',[target.id])).rows[0];
    assert.equal((await current()).status,'active');
    await email.run();
    assert.deepEqual(deliveries.map(row=>row.To),['fixture@example.invalid']);
    await delay(5500);
    assert.equal((await current()).status,'active');

    const until = Date.now() + MONITOR_MS + 8000;
    while ((await current()).status === 'active' && Date.now() < until) await delay(100);
    assert.equal((await current()).status,'in_progress');
    const visibleAt = (await pool.query('SELECT clock_timestamp() AS at')).rows[0].at;
    const evidence = async () => (await pool.query(`
      SELECT captured_at FROM guard_operational_source_events
      WHERE source_type='incident' AND payload->>'id'=$1::text AND payload->>'status'='in_progress'
    `,[target.id])).rows;
    const timed = await evidence();
    assert.equal(timed.length,1);
    const capturedLagMs = timed[0].captured_at - target.due_at;
    const observedCommitLagMs = visibleAt - target.due_at;
    assert.ok(capturedLagMs>=0 && observedCommitLagMs>=capturedLagMs && observedCommitLagMs<=MONITOR_MS+5000);
    assert.equal((await current()).resolved_time,null);
    const waitForCompletedCycle = async (after, timeout) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const {rows:[runtime]} = await pool.query('SELECT last_success_at, last_work FROM guard_operational_runtime');
        if (runtime.last_success_at > after) return runtime;
        await delay(100);
      }
      assert.fail('No completed monitor cycle after ' + after.toISOString());
    };
    // The incident write commits before the rest of reconciliation. A visible
    // status is not a completion signal for that cycle or the next one.
    const transitionCycle = await waitForCompletedCycle(new Date(+timed[0].captured_at-1), 10000);
    // Both replicas can finish near the same timer tick. Wait for a cycle
    // from the following tick rather than another completion in this one.
    const followingTick = new Date(+timed[0].captured_at+MONITOR_MS-5000);
    const nextCycle = await waitForCompletedCycle(followingTick, MONITOR_MS+10000);
    assert.equal(nextCycle.last_work.incidentsAdvanced,0);
    assert.equal((await evidence()).length,1);
    console.log('INCIDENT_MONITOR_TIMER_EVIDENCE',JSON.stringify({
      monitorIntervalMs:MONITOR_MS,backendProcesses:2,httpRequests:0,capturedLagMs,observedCommitLagMs,transitions:timed.length,
      firstCompletedCycleAfterTransitionAt:transitionCycle.last_success_at,
      nextCompletedCycleAt:nextCycle.last_success_at,nextCycleIncidentsAdvanced:nextCycle.last_work.incidentsAdvanced,
    }));
    monitor.stop();
    replica.send('stop');
    assert.deepEqual(await replicaExit,[0,null]);
    const idleDeadline = Date.now() + 10000;
    while ((pool.waitingCount || pool.idleCount !== pool.totalCount) && Date.now() < idleDeadline) await delay(20);
    assert.equal(pool.waitingCount,0,'local monitor has no pending connection');
    assert.equal(pool.idleCount,pool.totalCount,'local monitor has released its connection');
    await email.run();
    assert.equal(deliveries.length,1);

    const other = (await pool.query(`
      INSERT INTO incidents(incident_ref,company_id,site_id,status,auto_reset_time)
      VALUES ('SYN-OTHER',2,2,'active',LOCALTIMESTAMP+INTERVAL '1 hour') RETURNING id
    `)).rows[0].id;
    const seedDue = async reference => (await pool.query(`
      INSERT INTO incidents(incident_ref,company_id,site_id,status,auto_reset_time)
      VALUES ($1,1,1,'active',LOCALTIMESTAMP-INTERVAL '1 second') RETURNING id
    `,[reference])).rows[0].id;
    const awaitingClose = await seedDue('SYN-CLOSE-FIRST');
    const source = fs.readFileSync(path.join(root,'server.js'),'utf8');
    const routes = new Map(), rbac = createDashboardRbac({pool});
    const routeApp = {
      get:(route,_auth,handler)=>routes.set('GET '+route,handler),
      post:(route,_auth,handler)=>routes.set('POST '+route,handler),
    };
    const register = (start,end) => runInNewContext(source.slice(start,end),{
      app:routeApp,requireAuth(){},pool,parseIncidentPage,readIncidentSnapshot,console,
      archivedSiteResponse:()=>assert.fail('unexpected archived response'),
    });
    const first = source.indexOf('async function sendIncidentWorkspace');
    register(first,source.indexOf('app.get("/incidents/site-monitoring"',first));
    const resolution = source.indexOf('"/incidents/:id/resolve",');
    register(source.lastIndexOf('app.post(',resolution),source.indexOf('app.get("/incidents/history"',resolution));
    const request = async (method,route,company,permissions,query={},params={})=>{
      const req={method,path:route,originalUrl:route,query,params,
        auth:{effective_company_id:company,permissions,username:'fixture-admin'},body:{admin_notes:'synthetic close'}};
      const response={status:200,body:null};
      const res={set(){return this;},status(value){response.status=value;return this;},json(body){response.body=body;return this;}};
      await rbac.enforceRequestPermission(req,res,()=>routes.get(method+' '+route)(req,res));
      return response;
    };
    const openRoute = '/incidents/workspace', closeRoute = '/incidents/:id/resolve';
    const list = (company, focus) => request('GET',openRoute,company,['incidents.view'],{focused_incident_id:String(focus)});
    const close = (incidentId, company=1, permissions=['incidents.manage']) =>
      request('POST',closeRoute,company,permissions,{}, {id:String(incidentId)});
    const before = (await list(1,awaitingClose)).body.workspace;
    assert.equal(before.focus.status,'active');
    assert.equal(before.counts.active,1);
    assert.equal(before.counts.in_progress,1);
    assert.equal(before.site_counts[1],2);
    assert.equal((await list(2,awaitingClose)).body.workspace.focus,null);
    assert.deepEqual((await list(2,awaitingClose)).body.workspace.items.map(i=>i.id),[other]);
    assert.equal((await request('GET',openRoute,1,['dashboard.view'])).status,403);
    assert.equal((await close(awaitingClose,1,['incidents.view'])).status,403);
    assert.equal((await close(awaitingClose,2)).status,404);

    const lockClient = await pool.connect();
    try {
      await lockClient.query('BEGIN');
      await lockClient.query('SELECT id FROM incidents WHERE id=$1 FOR UPDATE',[awaitingClose]);
      const closing = close(awaitingClose);
      assert.equal((await monitor.reconcile()).incidentsAdvanced,0);
      await lockClient.query('COMMIT');
      assert.equal((await closing).status,200);

      const workerFirst = await seedDue('SYN-WORKER-FIRST');
      await lockClient.query('BEGIN');
      assert.equal(await advanceDueIncidents(lockClient),1);
      const closingSecond = close(workerFirst);
      let waiting = false;
      for(let attempts=0;attempts<80&&!waiting;attempts++){
        const {rows:[state]}=await pool.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT i.status, s.status AS site_status%') AS waiting`);
        waiting=state.waiting;
        if(!waiting) await delay(20);
      }
      await lockClient.query('COMMIT');
      assert.ok(waiting,'real resolution transaction waited for the worker');
      assert.equal((await closingSecond).status,200);
      assert.equal((await close(workerFirst)).body.already_applied,true);
      assert.deepEqual((await pool.query(
        'SELECT status,(SELECT count(*)::int FROM incident_resolution_actions a WHERE a.incident_id=i.id) AS actions FROM incidents i WHERE id=ANY($1::bigint[]) ORDER BY id',
        [[awaitingClose,workerFirst]])).rows,[{status:'resolved',actions:1},{status:'resolved',actions:1}]);
      assert.equal((await monitor.reconcile()).incidentsAdvanced,0);
    } finally {await lockClient.query('ROLLBACK');lockClient.release();}

    const race = await seedDue('SYN-SNAPSHOT');
    const wrappedPool = {connect:async()=>{
      const client = await pool.connect();
      return {release:()=>client.release(),query:async(...args)=>{
        const result = await client.query(...args);
        if(String(args[0]).includes('WITH eligible AS MATERIALIZED')){
          assert.equal((await monitor.reconcile()).incidentsAdvanced,1);
        }
        return result;
      }};
    }};
    const sameVersion = await readIncidentSnapshot(wrappedPool,1,parseIncidentPage({focused_incident_id:race}));
    assert.equal(sameVersion.counts.active,1);
    assert.equal(sameVersion.items.find(i=>i.id===race).status,'active');
    assert.equal(sameVersion.focus.status,'active');
    const committed = (await list(1,race)).body.workspace;
    assert.equal(committed.focus.status,'in_progress');
    assert.equal(committed.counts.active,0);
    assert.equal(committed.counts.in_progress,2);
    assert.equal(committed.site_counts[1],2);
    await email.run();
    assert.equal(deliveries.length,1);
    assert.deepEqual(errors,[]);
    console.log('INCIDENT_MONITOR_CONTRACT_EVIDENCE',JSON.stringify({
      repeats:true,closeFirst:true,workerFirst:true,consistentSnapshot:true,crossTenant:true,
      permissions:true,mockedInitialEmails:deliveries.length,mockedTransitionEmails:0,
    }));
  } finally {
    monitor.stop();
    email.stop();
    if (replica?.exitCode === null) {replica.kill();await replicaExit;}
    await pool.end();
    await admin.query('DROP DATABASE ' + name);
    await admin.end();
  }
});
