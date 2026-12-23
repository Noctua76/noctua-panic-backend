const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {Pool}=require('pg');const {createGuardOperationalService,RULES}=require('../operations/guard-operational');
const root=path.join(__dirname,'..');
const sqlBlocks=()=>['server.js','admin/companies.js'].flatMap(file=>[...fs.readFileSync(path.join(root,file),'utf8').matchAll(/UPDATE guard_sessions\b[^`]*`/g)].filter(m=>/logout_time\s*=/.test(m[0])).map(m=>({file,sql:m[0]})));
test('all eight existing logout writers annotate provenance without replacing their NOW/Athens clock expressions',()=>{
 const blocks=sqlBlocks();assert.equal(blocks.length,8);
 for(const {sql} of blocks){assert.match(sql,/set_config\('aegis.guard_logout_basis','(?:database-session|Europe\/Athens)@'\|\|md5\(current_query\(\)\),true\)/);assert.match(sql,/logout_time IS NULL/);}
 assert.equal(blocks.filter(b=>b.sql.includes("'database-session@'")).length,4);assert.equal(blocks.filter(b=>b.sql.includes("'Europe/Athens@'")).length,4);
 const source=fs.readFileSync(path.join(root,'server.js'),'utf8');const login=source.slice(source.indexOf('      INSERT INTO guard_sessions ('),source.indexOf('  RETURNING *',source.indexOf('      INSERT INTO guard_sessions (')));assert.match(login,/aegis.guard_login_basis/);
});
const url=process.env.TEST_DATABASE_URL;
test('production-equivalent PostgreSQL clocks: UTC naive sources, mixed session writers, DST, receipts and reconciliation',{skip:!url,timeout:60000},async t=>{
 assert.ok(['localhost','127.0.0.1','::1'].includes(new URL(url).hostname));const database='ops_clock_'+process.pid+'_'+Date.now();const admin=new Pool({connectionString:url});await admin.query('CREATE DATABASE '+database+' TEMPLATE template0');const isolated=new URL(url);isolated.pathname='/'+database;const pool=new Pool({connectionString:isolated.toString(),options:'-c timezone=UTC'});const errors=[];const service=createGuardOperationalService({pool,logger:{error:(...a)=>errors.push(a)}});
 try{
 await pool.query(`CREATE TABLE companies(id integer PRIMARY KEY,timezone varchar(80),status text NOT NULL DEFAULT 'active');CREATE TABLE sites(id integer PRIMARY KEY,company_id integer,name text,status text NOT NULL DEFAULT 'active');CREATE TABLE guards(id integer PRIMARY KEY,site_id integer,full_name text,access_mode text DEFAULT 'standard');CREATE TABLE users(id integer PRIMARY KEY);
 CREATE TABLE guard_sessions(id serial PRIMARY KEY,guard_id integer,site_id integer,login_time timestamp DEFAULT NOW(),logout_time timestamp,scheduled_shift_start timestamp,scheduled_shift_end_at timestamptz,scheduled_shift_start_at timestamptz,scheduled_shift_end timestamp,status text,last_heartbeat timestamp);
 CREATE TABLE incidents(id bigserial PRIMARY KEY,company_id integer,site_id bigint,guard_ref bigint,guard_session_id integer,trigger_time timestamp DEFAULT NOW(),resolved_time timestamp,auto_reset_time timestamp,status text);
 CREATE TABLE patrol_points(id integer PRIMARY KEY,active boolean DEFAULT true);CREATE TABLE patrol_schedules(id bigserial PRIMARY KEY,site_id integer,patrol_point_id integer,schedule_type text,active boolean DEFAULT true,created_at timestamptz DEFAULT NOW(),interval_hours integer,start_time time,scheduled_date date,scheduled_time time);
 CREATE TABLE random_patrol_days(id bigint PRIMARY KEY,company_id integer,site_id integer,patrol_point_id integer,timezone varchar(80));CREATE TABLE random_patrol_occurrences(id bigint PRIMARY KEY,company_id integer,site_id integer,random_patrol_day_id bigint,scheduled_at timestamp);
 CREATE TABLE patrol_logs(id bigserial PRIMARY KEY,site_id integer,guard_id integer,session_id integer,schedule_id bigint,schedule_type text,scheduled_at timestamp,random_occurrence_id bigint,completion_status text,patrol_time timestamp DEFAULT NOW());CREATE TABLE patrol_corrections(id bigserial PRIMARY KEY,company_id integer,site_id integer,occurrence_key text,field_name text,corrected_value text,corrected_at timestamptz DEFAULT NOW());CREATE TABLE company_inactive_intervals(id bigserial PRIMARY KEY,company_id integer,started_at timestamptz,ended_at timestamptz);
 INSERT INTO companies(id,timezone) VALUES(1,'Europe/Athens'),(2,'Europe/Athens');INSERT INTO sites(id,company_id,name) VALUES(1,1,'Synthetic Clock Site'),(2,2,'Other Tenant');INSERT INTO guards VALUES(1,1,'Synthetic Guard','standard'),(2,2,'Other Tenant Guard','standard');INSERT INTO users VALUES(1);INSERT INTO patrol_points VALUES(1,true);
 INSERT INTO guard_sessions(id,guard_id,site_id,login_time,scheduled_shift_start,scheduled_shift_end) VALUES(1,1,1,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '1 hour',(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '3 hours',(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '3 hours');`);
 await pool.query(fs.readFileSync(path.join(root,'database/2026-09-27-company-inactive-intervals.sql'),'utf8').split('CREATE OR REPLACE FUNCTION is_company_operational_at(')[1].replace(/^/,'CREATE OR REPLACE FUNCTION is_company_operational_at('));
 await pool.query(fs.readFileSync(path.join(root,'database/2026-12-05-guard-operational-intelligence.sql'),'utf8'));
  await pool.query(fs.readFileSync(path.join(root,'database/2026-12-16-guards-operations-review.sql'),'utf8'));
 const reconcile=async()=>{const result=await service.reconcile();assert.ok(result,JSON.stringify(errors));return result;};
 const scalar=async(sql,params=[])=>(await pool.query(sql,params)).rows[0];
 await t.test('winter/summer explicit offsets and DST gap/fold physical events are not invented',async()=>{
  for(const [text,expected] of [['2026-01-15T12:00:00+02:00','2026-01-15T10:00:00.000Z'],['2026-07-15T12:00:00+03:00','2026-07-15T09:00:00.000Z'],['2026-07-15T09:00:00Z','2026-07-15T09:00:00.000Z']])assert.equal((await scalar('SELECT guard_ops_time_decode($1,NULL) AS t',[text])).t.toISOString(),expected);
  for(const value of ['2026-03-29 03:30:00','2026-10-25 03:30:00'])assert.equal((await scalar("SELECT guard_ops_time_decode($1,'Europe/Athens',true) AS t",[value])).t,null);
  assert.equal((await scalar("SELECT guard_ops_time_decode('2026-01-15 12:00:00','Europe/Athens',true) AS t")).t.toISOString(),'2026-01-15T10:00:00.000Z');assert.equal((await scalar("SELECT guard_ops_time_decode('2026-07-15 12:00:00','Europe/Athens',true) AS t")).t.toISOString(),'2026-07-15T09:00:00.000Z');
 });
 await t.test('naive UTC incidents retain exact eight-second source durations across midnight, seasons and delayed receipts',async()=>{
  for(const instant of ['2026-01-15T23:59:58Z','2026-07-15T23:59:58Z','2026-03-29T00:59:58Z','2026-10-25T00:59:58Z']){
   const id=(await scalar("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status,trigger_time) VALUES(1,1,1,1,'active',$1::timestamptz) RETURNING id",[instant])).id;
   await pool.query("UPDATE incidents SET status='resolved',resolved_time=$2::timestamptz+INTERVAL '8 seconds' WHERE id=$1",[id,instant]);
   // Real trigger-produced metadata is copied into explicitly synthetic delayed
   // envelopes; immutable original receipts remain intact, only marked consumed.
   const envelopes=(await pool.query("SELECT payload FROM guard_operational_source_events WHERE source_type='incident' AND payload->>'id'=$1 ORDER BY id",[String(id)])).rows;
   await pool.query("UPDATE guard_operational_source_events SET processed_at=clock_timestamp() WHERE processed_at IS NULL AND source_type='incident' AND payload->>'id'=$1",[String(id)]);
   for(let n=0;n<envelopes.length;n++)await pool.query("INSERT INTO guard_operational_source_events(source_type,payload,captured_at) VALUES('incident',$1,NOW()-INTERVAL '2 hours'+$2::int*INTERVAL '8 seconds')",[envelopes[n].payload,n]);
   await reconcile();const h=await scalar("SELECT *,EXTRACT(EPOCH FROM(source_ended_at-source_started_at))::int AS seconds FROM guard_operational_history WHERE incident_id=$1",[id]);assert.equal(h.source_started_at.toISOString(),new Date(instant).toISOString());assert.equal(h.seconds,8);assert.ok(h.observed_at>h.source_start_captured_at);assert.ok(h.ended_at>=h.started_at);
  }
 });
 await t.test('Panic-first reconciliation and source closure work when close receipt is behind a bounded backlog',async()=>{
  const id=(await scalar("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status,trigger_time) VALUES(1,1,1,1,'active',NOW()-INTERVAL '10 seconds') RETURNING id")).id;let work=await reconcile();assert.ok(work.critical>0);await pool.query("INSERT INTO guard_operational_source_events(source_type,payload) SELECT 'incident',jsonb_build_object('id',100000+n,'company_id',1,'site_id',1,'guard_ref',NULL,'status','resolved') FROM generate_series(1,250) n");await pool.query("UPDATE incidents SET status='resolved',resolved_time=NOW() WHERE id=$1",[id]);await reconcile();const h=await scalar('SELECT * FROM guard_operational_history WHERE incident_id=$1',[id]);assert.ok(h.ended_at);assert.ok(h.source_ended_at>h.source_started_at);assert.ok(h.source_end_captured_at);await reconcile();
 });
 await t.test('all actual mixed logout expressions keep identical physical instants; logout never resolves Panic',async()=>{
  const panic=(await scalar("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status) VALUES(1,1,1,1,'active') RETURNING id")).id;
  let id=10;
  for(const {sql} of sqlBlocks()){
   const expression=sql.match(/CASE WHEN set_config\('aegis.guard_logout_basis'[\s\S]*? END/)[0];const c=await pool.connect();try{await c.query('BEGIN');await c.query(`INSERT INTO guard_sessions(id,guard_id,site_id,login_time) VALUES($1,1,1,CASE WHEN set_config('aegis.guard_login_basis','Europe/Athens@'||md5(current_query()),true) IS NOT NULL THEN (NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '8 seconds' END)`,[id]);await c.query(`UPDATE guard_sessions gs SET logout_time=${expression},status='synthetic_end' WHERE gs.id=$1`,[id]);await c.query('COMMIT');}finally{c.release();}
   await reconcile();const h=await scalar("SELECT *,EXTRACT(EPOCH FROM(source_ended_at-source_started_at))::int AS seconds FROM guard_operational_history WHERE source_type='session' AND session_id=$1",[id]);assert.equal(h.seconds,8,sql);id++;
  }
  assert.equal((await scalar('SELECT COUNT(*)::int AS n FROM guard_operational_history WHERE incident_id=$1 AND ended_at IS NULL',[panic])).n,1);await pool.query("UPDATE incidents SET status='resolved',resolved_time=NOW() WHERE id=$1",[panic]);await reconcile();
 });
 await t.test('winter/summer overnight sessions preserve both verified logout bases and reject ambiguous physical wall time',async()=>{
  let id=30;
  for(const instant of ['2026-01-15T21:59:58Z','2026-07-15T20:59:58Z'])for(const basis of ['database-session','Europe/Athens']){
   const c=await pool.connect();try{await c.query('BEGIN');await c.query(`INSERT INTO guard_sessions(id,guard_id,site_id,login_time) VALUES($1,1,1,CASE WHEN set_config('aegis.guard_login_basis','Europe/Athens@'||md5(current_query()),true) IS NOT NULL THEN $2::timestamptz AT TIME ZONE 'Europe/Athens' END)`,[id,instant]);
    const value=basis==='database-session'?"$2::timestamptz+INTERVAL '8 seconds'":"($2::timestamptz+INTERVAL '8 seconds') AT TIME ZONE 'Europe/Athens'";
    await c.query(`UPDATE guard_sessions SET logout_time=CASE WHEN set_config('aegis.guard_logout_basis','${basis}@'||md5(current_query()),true) IS NOT NULL THEN ${value} END WHERE id=$1`,[id,instant]);await c.query('COMMIT');
   }finally{c.release();}await reconcile();const h=await scalar("SELECT *,EXTRACT(EPOCH FROM(source_ended_at-source_started_at))::int AS seconds FROM guard_operational_history WHERE source_type='session' AND session_id=$1",[id]);assert.equal(h.source_started_at.toISOString(),new Date(instant).toISOString());assert.equal(h.seconds,8);id++;
  }
  await pool.query(`INSERT INTO guard_sessions(id,guard_id,site_id,login_time) VALUES(39,1,1,CASE WHEN set_config('aegis.guard_login_basis','Europe/Athens@'||md5(current_query()),true) IS NOT NULL THEN TIMESTAMP '2026-10-25 03:30:00' END)`);await pool.query(`UPDATE guard_sessions SET logout_time=CASE WHEN set_config('aegis.guard_logout_basis','Europe/Athens@'||md5(current_query()),true) IS NOT NULL THEN TIMESTAMP '2026-10-25 03:30:08' END WHERE id=39`);await reconcile();const h=await scalar("SELECT source_started_at,source_ended_at FROM guard_operational_history WHERE source_type='session' AND session_id=39");assert.equal(h.source_started_at,null);assert.equal(h.source_ended_at,null);
 });
 await t.test('unproven legacy and unmarked logout clocks remain Unknown; statement-bound markers cannot leak',async()=>{
  await reconcile();assert.equal((await scalar("SELECT source_started_at FROM guard_operational_history WHERE source_type='session' AND session_id=1")).source_started_at,null);
  const c=await pool.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('aegis.guard_logout_basis','Europe/Athens@'||md5(current_query()),true)");await c.query("UPDATE guard_sessions SET logout_time=NOW() WHERE id=1");await c.query('COMMIT');}finally{c.release();}
  await reconcile();assert.equal((await scalar("SELECT source_ended_at FROM guard_operational_history WHERE source_type='session' AND session_id=1")).source_ended_at,null);
  const raw=(await scalar("SELECT to_jsonb(gs)->>'logout_time' AS t FROM guard_sessions gs WHERE id=10")).t;
  await pool.query('UPDATE guard_sessions SET logout_time=NULL WHERE id=10');await pool.query('UPDATE guard_sessions SET logout_time=$1::timestamp WHERE id=10',[raw]);assert.equal((await scalar("SELECT guard_ops_source_time('session','logout_time',$1,'10') AS t",[raw])).t,null,'new Unknown change must not reuse older matching verified value');await reconcile();
 });
 await t.test('naive patrol completion uses receipt provenance in late and ordinary paths; unknown clock still closes completed patrol',async()=>{
  // Only the isolated fixture activation is moved to cover already-due slots.
  await pool.query("UPDATE guard_operational_runtime SET activated_at=NOW()-INTERVAL '1 day'");
  // Reopen a uniquely owned synthetic session, keeping source ownership unchanged.
  await pool.query('UPDATE guard_sessions SET logout_time=NULL WHERE id=1');
  const make=async()=> (await scalar("INSERT INTO patrol_schedules(site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 1,1,'manual',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '10 minutes')::date,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '10 minutes')::time RETURNING id")).id;
  const id=await make();const log=(await scalar("INSERT INTO patrol_logs(site_id,guard_id,session_id,schedule_id,schedule_type,scheduled_at,completion_status,patrol_time) SELECT 1,1,1,id,'manual',scheduled_date+scheduled_time,'completed_late',NOW() FROM patrol_schedules WHERE id=$1 RETURNING id,patrol_time::text AS raw",[id]));await reconcile();const late=await scalar("SELECT * FROM guard_operational_history WHERE source_key=$1",['log:'+log.id]);assert.ok(late.source_ended_at);assert.equal(late.source_ended_at.toISOString(),new Date(log.raw+'Z').toISOString());
  const normal=await make();await reconcile();assert.ok((await pool.query("SELECT id FROM guard_operational_history WHERE source_type='patrol' AND ended_at IS NULL")).rowCount);
  // A pre-existing/uncertified completion must recover the assessment while its
  // source end remains Unknown. This is separate from completed existence.
  await pool.query('ALTER TABLE patrol_logs DISABLE TRIGGER guard_ops_patrol_source');try{await pool.query("INSERT INTO patrol_logs(site_id,guard_id,session_id,schedule_id,schedule_type,scheduled_at,completion_status) SELECT 1,1,1,id,'manual',scheduled_date+scheduled_time,'completed' FROM patrol_schedules WHERE id=$1",[normal]);}finally{await pool.query('ALTER TABLE patrol_logs ENABLE TRIGGER guard_ops_patrol_source');}
  await pool.query('UPDATE guard_operational_patrol_observations SET next_evaluation_at=clock_timestamp() WHERE schedule_id=$1',[normal]);await reconcile();const done=await scalar('SELECT h.* FROM guard_operational_history h JOIN guard_operational_patrol_observations o USING(company_id,source_key) WHERE o.schedule_id=$1 ORDER BY h.id DESC LIMIT 1',[normal]);assert.ok(done.ended_at);assert.equal(done.source_ended_at,null);
 });
 await t.test('10,000 unchanged source updates retain indexed clock boundaries and Panic priority',async()=>{
  const row=await scalar("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status,trigger_time) VALUES(1,1,1,1,'active',NOW()-INTERVAL '20 seconds') RETURNING id,to_jsonb(incidents)->>'trigger_time' AS raw");
  await pool.query(`DO $fixture$ BEGIN FOR n IN 1..10000 LOOP UPDATE incidents SET status='in_progress' WHERE id=${Number(row.id)}; END LOOP; END $fixture$`);
  await pool.query('ANALYZE guard_operational_source_events');
  const plan=(await pool.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT payload#>>'{_time,trigger_time,utc}' FROM guard_operational_source_events WHERE source_type='incident' AND payload->>'id'=$1 AND payload->>'trigger_time'=$2 AND payload#>>'{_time,trigger_time,changed}'='true' ORDER BY id DESC LIMIT 1`,[String(row.id),row.raw])).rows[0]['QUERY PLAN'][0];
  const nodes=n=>[n,...(n.Plans||[]).flatMap(nodes)];assert.equal(plan.Plan['Actual Rows'],1);assert.ok(nodes(plan.Plan).some(n=>n['Index Name']==='guard_ops_clock_trigger_time'));assert.ok(nodes(plan.Plan).every(n=>(n['Rows Removed by Filter']||0)<=1));
  const work=await reconcile();assert.ok(work.critical>0);const h=await scalar('SELECT source_started_at FROM guard_operational_history WHERE incident_id=$1',[row.id]);assert.equal(h.source_started_at.toISOString(),new Date(row.raw+'Z').toISOString());
  console.log('OPERATIONAL_CLOCK_INDEX_EVIDENCE',JSON.stringify({unchangedSourceUpdates:10000,verifiedBoundaryRows:1,index:'guard_ops_clock_trigger_time',panicFirst:true,plan}));
 });
 assert.ok(RULES.filter(r=>['GPS_STALE','HEARTBEAT_LOSS'].includes(r.code)).every(r=>!r.enabled));assert.deepEqual(errors,[]);
 console.log('OPERATIONAL_PRODUCTION_TIME_EVIDENCE',JSON.stringify({productionNaiveTypes:true,databaseTimezone:'UTC',tenantTimezone:'Europe/Athens',seasonsAndDstTransitions:4,exactSourceSeconds:8,mixedLogoutWriters:8,overnightSessionBases:4,ambiguousPhysicalEventsUnknown:true,unknownLegacyPreserved:true,statementMarkerIsolation:true,lateAndOrdinaryCompletion:true,panicPriorityPreserved:true}));
 }finally{service.stop();await pool.end();await admin.query('DROP DATABASE '+database);await admin.end();}
});
