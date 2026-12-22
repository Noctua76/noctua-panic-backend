const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto'),{execFileSync}=require('node:child_process');
const {Pool}=require('pg'),express=require('express');
const {createGuardOperationalService,RULES,connectBounded,readOnly}=require('../operations/guard-operational');
const {registerGuardOperationalRoutes}=require('../operations/guard-operational-routes');
const url=process.env.TEST_DATABASE_URL;
test('real PostgreSQL guard intelligence: durable concurrent sources, severity, patrols, permissions, history and restart',{skip:!url&&'TEST_DATABASE_URL required',timeout:360000},async t=>{
 assert.ok(['localhost','127.0.0.1','::1'].includes(new URL(url).hostname),'isolated database only');
 const admin=new Pool({connectionString:url}),schema='guard_ops_'+process.pid+'_'+Date.now();await admin.query(`CREATE SCHEMA ${schema}`);
 const pool=new Pool({connectionString:url,options:`-c search_path=${schema}`,max:8});let server;
 const svc=createGuardOperationalService({pool,logger:{error:()=>{}}});
 try{
  await pool.query(`CREATE TABLE companies(id integer PRIMARY KEY,timezone text,status text NOT NULL DEFAULT 'active');CREATE TABLE sites(id integer PRIMARY KEY,company_id integer REFERENCES companies(id),name text,status text NOT NULL DEFAULT 'active');CREATE TABLE guards(id integer PRIMARY KEY,site_id integer REFERENCES sites(id),full_name text,access_mode text DEFAULT 'standard');CREATE TABLE users(id integer PRIMARY KEY);
   CREATE TABLE guard_sessions(id serial PRIMARY KEY,guard_id integer REFERENCES guards(id),site_id integer REFERENCES sites(id),login_time timestamp DEFAULT (NOW() AT TIME ZONE 'Europe/Athens'),logout_time timestamp,scheduled_shift_start timestamp,scheduled_shift_end_at timestamptz,scheduled_shift_start_at timestamptz,scheduled_shift_end timestamp);
   CREATE INDEX guard_ops_session_instant_window ON guard_sessions USING gist(tstzrange(scheduled_shift_start_at,GREATEST(scheduled_shift_start_at,scheduled_shift_end_at),'[)')) WHERE scheduled_shift_start_at IS NOT NULL AND scheduled_shift_end_at>scheduled_shift_start_at;
   CREATE TABLE incidents(id bigserial PRIMARY KEY,company_id integer,site_id integer,guard_ref integer,guard_session_id integer,trigger_time timestamptz DEFAULT NOW(),resolved_time timestamptz,auto_reset_time timestamp,status text);
   CREATE TABLE patrol_points(id integer PRIMARY KEY,active boolean DEFAULT true);CREATE TABLE patrol_schedules(id bigserial PRIMARY KEY,site_id integer,patrol_point_id integer,schedule_type text,active boolean DEFAULT true,created_at timestamptz DEFAULT NOW(),interval_hours integer,start_time time,scheduled_date date,scheduled_time time);
   CREATE TABLE random_patrol_days(id bigint PRIMARY KEY,company_id integer,site_id integer,patrol_point_id integer,timezone text);CREATE TABLE random_patrol_occurrences(id bigint PRIMARY KEY,company_id integer,site_id integer,random_patrol_day_id bigint,scheduled_at timestamp);
   CREATE TABLE patrol_logs(id bigserial PRIMARY KEY,site_id integer,guard_id integer,session_id integer,schedule_id bigint,schedule_type text,scheduled_at timestamp,random_occurrence_id bigint,completion_status text,patrol_time timestamptz DEFAULT NOW());
   CREATE TABLE patrol_corrections(id bigserial PRIMARY KEY,company_id integer DEFAULT 1,site_id integer DEFAULT 1,occurrence_key text,field_name text,corrected_value text,corrected_at timestamptz DEFAULT NOW());
   CREATE TABLE company_inactive_intervals(id bigserial PRIMARY KEY,company_id integer,started_at timestamptz,ended_at timestamptz);
   INSERT INTO companies(id,timezone) VALUES(1,'Europe/Athens'),(2,'America/New_York');INSERT INTO sites(id,company_id,name) VALUES(1,1,'North'),(2,1,'West'),(3,2,'Tenant Two');INSERT INTO guards VALUES(1,1,'Guard Alpha','standard'),(2,2,'Guard Beta','standard'),(3,3,'Other Tenant','standard');INSERT INTO users VALUES(1),(2);
   INSERT INTO guard_sessions(id,guard_id,site_id,scheduled_shift_start,scheduled_shift_end) VALUES(10,1,1,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '3 hours',(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '3 hours'),(20,2,2,NULL,NULL),(30,3,3,NULL,NULL);
   INSERT INTO incidents(company_id,site_id,guard_ref,status,trigger_time) VALUES(1,1,1,'active',NOW()-INTERVAL '2 days');`);
  // Execute the production calendar function, not an always-true fixture.
  await pool.query(fs.readFileSync(path.join(__dirname,'../database/2026-09-27-company-inactive-intervals.sql'),'utf8').split('CREATE OR REPLACE FUNCTION is_company_operational_at(')[1].replace(/^/, 'CREATE OR REPLACE FUNCTION is_company_operational_at('));
  await pool.query(fs.readFileSync(path.join(__dirname,'../database/2026-12-05-guard-operational-intelligence.sql'),'utf8'));
  await pool.query(fs.readFileSync(path.join(__dirname,'../database/2026-12-16-guards-operations-review.sql'),'utf8'));
  await t.test('activation never invents pre-activation intervals; nullable legacy session uses explicit guard_ref',async()=>{
   assert.equal((await pool.query('SELECT COUNT(*) FROM guard_operational_history')).rows[0].count,'0');await svc.reconcile();
   const h=(await pool.query("SELECT * FROM guard_operational_history WHERE reason_code='PANIC_OPEN'")).rows[0];assert.ok(h);assert.equal(h.session_id,null);assert.ok(h.started_at>h.source_started_at);assert.ok(h.started_at>=(await pool.query('SELECT activated_at FROM guard_operational_runtime')).rows[0].activated_at);
   await pool.query("UPDATE incidents SET status='resolved' WHERE id=1");await svc.reconcile();
  });
  let incidentId,attentionId;
  await t.test('normal→Attention→Critical→Attention→normal; simultaneous reasons; real UTC durations',async()=>{
   // Only the synthetic fixture activation is moved to exercise already-due slots.
   await pool.query("UPDATE guard_operational_runtime SET activated_at=NOW()-INTERVAL '1 day',last_success_at=NULL");
   await pool.query("INSERT INTO patrol_points VALUES(1,true);INSERT INTO patrol_schedules(site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 1,1,'manual',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '10 minutes')::date,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '10 minutes')::time");
   await svc.reconcile();await svc.reconcile();let current=await svc.current(1);assert.equal(current.status,'ready');assert.equal(current.guards.find(g=>g.guard_id===1).severity,'attention');
   attentionId=(await pool.query("SELECT id FROM guard_operational_history WHERE reason_code='PATROL_OVERDUE' AND ended_at IS NULL")).rows[0].id;
   incidentId=(await pool.query("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status) VALUES(1,1,1,10,'active') RETURNING id")).rows[0].id;
   await svc.reconcile();current=await svc.current(1);let guard=current.guards.find(g=>g.guard_id===1);assert.equal(guard.severity,'critical');assert.equal(guard.causes.length,2);
   await pool.query("UPDATE incidents SET status='in_progress' WHERE id=$1",[incidentId]);await svc.reconcile();assert.equal((await svc.current(1)).guards.find(g=>g.guard_id===1).severity,'critical');
   await pool.query("UPDATE incidents SET status='resolved' WHERE id=$1",[incidentId]);await svc.reconcile();assert.equal((await svc.current(1)).guards.find(g=>g.guard_id===1).severity,'attention');
   await pool.query("INSERT INTO patrol_logs(site_id,guard_id,session_id,schedule_id,schedule_type,scheduled_at,completion_status) SELECT 1,1,10,id,'manual',scheduled_date+scheduled_time,'completed' FROM patrol_schedules WHERE id=1");await svc.reconcile();
   await svc.reconcile();assert.equal((await svc.current(1)).guards.find(g=>g.guard_id===1).severity,'normal');
   const h=(await pool.query('SELECT * FROM guard_operational_history WHERE id=$1',[attentionId])).rows[0];assert.ok(h.ended_at>=h.started_at);assert.equal(h.resolution_reason,'patrol_completed');
  });
  await t.test('Critical survives logout; no Site-only association; concurrent sources deduplicate',async()=>{
   const row=(await pool.query("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status) VALUES(1,1,1,10,'active') RETURNING id")).rows[0];incidentId=row.id;
   await pool.query("UPDATE guard_sessions SET logout_time=NOW() WHERE id=10");await svc.reconcile();let g=(await svc.current(1)).guards.find(g=>g.guard_id===1);assert.equal(g.severity,'critical');assert.equal(g.on_duty,false);
   await Promise.all(Array.from({length:12},()=>pool.query("UPDATE incidents SET status='in_progress' WHERE id=$1",[incidentId])));
   await svc.reconcile();assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE incident_id=$1 AND ended_at IS NULL",[incidentId])).rows[0].count,'1');
   await pool.query("INSERT INTO incidents(company_id,site_id,guard_ref,status) VALUES(1,1,NULL,'active'),(1,1,3,'active')");assert.equal((await svc.current(1)).guards.filter(g=>g.severity==='critical').length,1);assert.equal((await svc.current(2)).guards.filter(g=>g.severity==='critical').length,0);
  });
  let auth={user_id:1,username:'verified-admin',effective_company_id:1,permissions:['guards.view','guards.manage']};
  const app=express();app.use(express.json());registerGuardOperationalRoutes({app,pool,service:svc,requireAuth:(req,_res,next)=>{req.auth=auth;next()}});
  server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s))});const base='http://127.0.0.1:'+server.address().port;
  const request=async(p,body)=>{const r=await fetch(base+p,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});return {status:r.status,data:await r.json()}};
  const getCritical=async()=>(await pool.query("SELECT id FROM guard_operational_history WHERE incident_id=$1 AND ended_at IS NULL",[incidentId])).rows[0].id;
  await t.test('acknowledge is not resolution; notes and verified actors are immutable/idempotent',async()=>{
   const id=await getCritical(),key=randomUUID(),url='/guards/operational/history/'+id;
   assert.equal((await request(url+'/acknowledge',{request_id:key})).status,200);assert.equal((await request(url+'/acknowledge',{request_id:key})).status,200);
   assert.equal((await svc.current(1)).guards.find(g=>g.guard_id===1).severity,'critical');
   assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_actions WHERE history_id=$1 AND action='acknowledged'",[id])).rows[0].count,'1');
   const n=randomUUID();assert.equal((await request(url+'/notes',{request_id:n,note:'<script>synthetic note</script>',actor_user_id:999})).status,200);assert.equal((await request(url+'/notes',{request_id:n,note:'<script>synthetic note</script>'})).status,200);assert.equal((await request(url+'/notes',{request_id:n,note:'different'})).status,409);
   const a=(await pool.query("SELECT * FROM guard_operational_actions WHERE request_key=$1",[n])).rows[0];assert.equal(a.actor_user_id,1);assert.equal(a.actor_name,'verified-admin');
   await assert.rejects(pool.query("UPDATE guard_operational_actions SET note='tamper' WHERE id=$1",[a.id]),/IMMUTABLE/);await assert.rejects(pool.query('DELETE FROM guard_operational_history WHERE id=$1',[id]),/IMMUTABLE/);
   const ended=(await pool.query('SELECT ended_at FROM guard_operational_history WHERE id=$1',[id])).rows[0];assert.equal(ended.ended_at,null);
  });
  await t.test('tenant isolation, read-only preview, System Owner context restrictions and pagination',async()=>{
   const id=await getCritical();auth={...auth,effective_company_id:2,user_id:2};assert.equal((await request('/guards/operational/history/'+id+'/notes',{request_id:randomUUID(),note:'denied'})).status,404);assert.ok((await request('/guards/operational/history?company_id=1')).data.items.every(h=>h.company_id===2&&h.guard_id===3));
   auth={...auth,effective_company_id:1,user_id:1,access_mode:'read_only'};assert.equal((await request('/guards/operational/history/'+id+'/acknowledge',{request_id:randomUUID()})).status,403);
   auth={...auth,access_mode:'standard',is_system_owner:true,tenant_context_active:true,tenant_context_can_mutate:false};assert.equal((await request('/guards/operational/history/'+id+'/notes',{request_id:randomUUID(),note:'denied'})).status,403);
   auth={user_id:1,username:'viewer',effective_company_id:1,permissions:['guards.view']};assert.equal((await request('/guards/operational/history/'+id+'/notes',{request_id:randomUUID(),note:'denied'})).status,403);
   const first=await request('/guards/operational/history?limit=2');assert.equal(first.data.items.length,2);assert.ok(first.data.next_cursor);const second=await request('/guards/operational/history?limit=2&cursor='+encodeURIComponent(first.data.next_cursor));assert.ok(!first.data.items.some(a=>second.data.items.some(b=>a.id===b.id)));
   assert.equal((await request('/guards/operational/history?severity=critical&state=active')).data.items.length,1);assert.equal((await request('/guards/operational/history?limit=1000')).status,400);
   auth={...auth,permissions:[]};assert.equal((await request('/guards/operational/history')).status,403);auth={...auth,permissions:['guards.view','guards.manage']};
  });
  await t.test('worker restart/concurrency retain ledger and never write on GET; stale telemetry is explicit',async()=>{
   const second=createGuardOperationalService({pool,logger:{error:()=>{}}});await Promise.all([svc.reconcile(),second.reconcile()]);
   const n=(await pool.query('SELECT COUNT(*) FROM guard_operational_history')).rows[0].count;await request('/guards/operational/history');await request('/guards/operational/current');assert.equal((await pool.query('SELECT COUNT(*) FROM guard_operational_history')).rows[0].count,n);
   const child=execFileSync(process.execPath,['-e',`const{Pool}=require('pg');const{createGuardOperationalService}=require('./operations/guard-operational');const p=new Pool({connectionString:process.env.TEST_DATABASE_URL,options:'-c search_path=${schema}'});createGuardOperationalService({pool:p}).current(1).then(x=>{console.log(x.guards.some(g=>g.severity==='critical'));return p.end()})`],{cwd:path.join(__dirname,'..'),env:process.env,timeout:15000,encoding:'utf8'});assert.equal(child.trim(),'true');
   await pool.query("UPDATE guard_operational_runtime SET last_success_at=NOW()-INTERVAL '10 minutes'");assert.equal((await svc.current(1)).status,'stale');await svc.reconcile();assert.equal((await svc.current(1)).status,'ready');
   assert.ok(RULES.filter(r=>['GPS_STALE','HEARTBEAT_LOSS'].includes(r.code)).every(r=>!r.enabled));
  });
  await t.test('missed patrol and existing correction; ambiguous owner is never inferred; overnight/local time',async()=>{
   await pool.query("UPDATE guard_sessions SET logout_time=NULL WHERE id=10;UPDATE guard_operational_runtime SET last_success_at=NULL;INSERT INTO patrol_schedules(site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 1,1,'manual',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '130 minutes')::date,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '130 minutes')::time");await svc.reconcile();
   assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE reason_code='PATROL_MISSED' AND ended_at IS NULL")).rows[0].count,'1');
   await pool.query("INSERT INTO patrol_corrections(occurrence_key,field_name,corrected_value) VALUES('manual-missed-2','outcome','COMPLETED')");await svc.reconcile();assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE reason_code='PATROL_MISSED' AND ended_at IS NULL")).rows[0].count,'0');
   await pool.query("INSERT INTO guards VALUES(11,1,'Ambiguous owner','standard');INSERT INTO guard_sessions(id,guard_id,site_id,scheduled_shift_start,scheduled_shift_end) SELECT 11,11,1,scheduled_shift_start,scheduled_shift_end FROM guard_sessions WHERE id=10;INSERT INTO patrol_schedules(site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 1,1,'manual',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '1 minute')::date,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '1 minute')::time");await svc.reconcile();assert.ok((await pool.query('SELECT ambiguous_patrols FROM guard_operational_runtime')).rows[0].ambiguous_patrols>0);assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_patrol_observations WHERE schedule_id=3")).rows[0].count,'0');
   assert.equal((await pool.query("SELECT guard_ops_source_utc('2026-12-05T23:30:00','Europe/Athens') AS t")).rows[0].t.toISOString(),'2026-12-05T21:30:00.000Z');assert.equal((await pool.query("SELECT guard_ops_source_utc('2026-12-06T01:30:00','Europe/Athens') AS t")).rows[0].t.toISOString(),'2026-12-05T23:30:00.000Z');
  });
  await t.test('source outbox preserves short incidents without ledger lock contention or sensitive content',async()=>{
   const blocker=await pool.connect();await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(1,2)');
   let event;
   try{
    const before=Date.now();event=(await pool.query("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status) VALUES(1,2,2,20,'active') RETURNING id")).rows[0];
    await pool.query("UPDATE incidents SET status='resolved' WHERE id=$1",[event.id]);assert.ok(Date.now()-before<1000,'no ledger advisory lock on source transactions');
   }finally{await blocker.query('ROLLBACK');blocker.release();}
   await svc.reconcile();const history=(await pool.query('SELECT * FROM guard_operational_history WHERE incident_id=$1',[event.id])).rows;
   assert.equal(history.length,1);assert.ok(history[0].ended_at);assert.equal(history[0].resolution_reason,'incident_resolved');
   const queue=(await pool.query("SELECT payload FROM guard_operational_source_events WHERE source_type='incident' ORDER BY id DESC LIMIT 1")).rows[0].payload;
   assert.deepEqual(Object.keys(queue).sort(),['id','company_id','site_id','guard_ref','guard_session_id','trigger_time','resolved_time','status','_time'].sort());
   await assert.rejects(pool.query("UPDATE guard_operational_source_events SET captured_at=NOW() WHERE id=(SELECT MAX(id) FROM guard_operational_source_events)"),/IMMUTABLE/);
   assert.equal((await pool.query('SELECT COUNT(*) FROM guard_operational_source_events WHERE processed_at IS NULL')).rows[0].count,'0');
  });
  await t.test('recurring and Random sources, completion and disabled schedules retain independent causes',async()=>{
   await pool.query("UPDATE guard_sessions SET logout_time=NOW() WHERE id=11;UPDATE guard_sessions SET scheduled_shift_end=NOW() AT TIME ZONE 'Europe/Athens' WHERE id=11;UPDATE guard_operational_runtime SET last_success_at=NULL;");
   await pool.query("INSERT INTO patrol_schedules(site_id,patrol_point_id,schedule_type,interval_hours,start_time,created_at) SELECT 1,1,'recurring',1,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '20 minutes')::time,NOW()-INTERVAL '20 minutes';INSERT INTO random_patrol_days VALUES(100,1,1,1,'Europe/Athens');INSERT INTO random_patrol_occurrences VALUES(100,1,1,100,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '15 minutes')");
   // End the conflicting synthetic session's ownership before either occurrence.
   await pool.query("UPDATE guard_sessions SET scheduled_shift_end=(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '1 hour' WHERE id=11");
   await svc.reconcile();const obs=(await pool.query("SELECT * FROM guard_operational_patrol_observations WHERE schedule_type IN ('recurring','random')")).rows;assert.ok(obs.some(o=>o.schedule_type==='recurring'));assert.ok(obs.some(o=>o.schedule_type==='random'));
   await pool.query("INSERT INTO random_patrol_days VALUES(101,1,1,1,'America/New_York');INSERT INTO random_patrol_occurrences VALUES(101,1,1,101,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '5 minutes')");await svc.reconcile();assert.equal((await pool.query('SELECT COUNT(*) FROM guard_operational_patrol_observations WHERE random_occurrence_id=101')).rows[0].count,'0');
   const random=obs.find(o=>o.schedule_type==='random');assert.ok((await pool.query("SELECT id FROM guard_operational_history WHERE source_key=$1 AND ended_at IS NULL",[random.source_key])).rowCount);
   await pool.query("INSERT INTO patrol_logs(site_id,guard_id,session_id,random_occurrence_id,schedule_type,completion_status) VALUES(1,1,10,100,'random','completed')");await svc.reconcile();
   assert.equal((await pool.query("SELECT id FROM guard_operational_history WHERE source_key=$1 AND ended_at IS NULL",[random.source_key])).rowCount,0);
   await pool.query("UPDATE patrol_schedules SET active=false WHERE schedule_type='recurring'");await svc.reconcile();assert.equal((await pool.query("SELECT h.id FROM guard_operational_history h JOIN guard_operational_patrol_observations o ON o.company_id=h.company_id AND o.source_key=h.source_key WHERE o.schedule_type='recurring' AND h.ended_at IS NULL")).rowCount,0);
  });
  await t.test('history/action keyset pagination retains microsecond precision, malformed inputs denied',async()=>{
   auth={user_id:1,username:'verified-admin',effective_company_id:1,permissions:['guards.view','guards.manage']};
   let next='',ids=[];do{const r=await request('/guards/operational/history?limit=1'+(next?'&cursor='+encodeURIComponent(next):''));assert.equal(r.status,200);ids.push(...r.data.items.map(h=>h.id));next=r.data.next_cursor;}while(next);
   assert.equal(ids.length,new Set(ids).size);assert.equal(ids.length,Number((await pool.query('SELECT COUNT(*) FROM guard_operational_history WHERE company_id=1')).rows[0].count));
   assert.equal((await request('/guards/operational/history?cursor='+Buffer.from(JSON.stringify({id:1,at:null})).toString('base64url'))).status,400);
   assert.equal((await request('/guards/operational/history?from=2026-12-06T00:00:00Z&to=2026-12-05T00:00:00Z')).status,400);
   const id=await getCritical();for(let i=0;i<22;i++)await request('/guards/operational/history/'+id+'/notes',{request_id:randomUUID(),note:'Synthetic action '+i});
   const h=(await request('/guards/operational/history?severity=critical&state=active')).data.items.find(h=>String(h.id)===String(id));assert.equal(h.actions.length,20);assert.equal(h.actions_more,true);
   const older=(await request('/guards/operational/history/'+id+'/actions?before='+h.actions.at(-1).id)).data;assert.ok(older.items.length);assert.ok(!older.items.some(a=>h.actions.some(b=>a.id===b.id)));
  });
  await t.test('real overnight 23:00–07:00 ownership includes 01:00 occurrence after midnight',async()=>{
   await pool.query("INSERT INTO sites(id,company_id,name) VALUES(4,1,'Overnight Post');INSERT INTO guards VALUES(4,4,'Night Guard','standard');UPDATE guard_operational_runtime SET last_success_at=NULL,activated_at=LEAST(activated_at,NOW()-INTERVAL '2 days');INSERT INTO guard_sessions(id,guard_id,site_id,login_time,logout_time,scheduled_shift_start,scheduled_shift_end) SELECT 40,4,4,(NOW() AT TIME ZONE 'Europe/Athens')::date-INTERVAL '1 day'+TIME '23:05',(NOW() AT TIME ZONE 'Europe/Athens')::date+TIME '07:00',(NOW() AT TIME ZONE 'Europe/Athens')::date-INTERVAL '1 day'+TIME '23:00',(NOW() AT TIME ZONE 'Europe/Athens')::date+TIME '07:00';INSERT INTO patrol_schedules(site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 4,1,'manual',(NOW() AT TIME ZONE 'Europe/Athens')::date,TIME '01:00'");
   // UTC instant is anchored in a fully completed previous night regardless of run hour.
   await pool.query("UPDATE guard_sessions SET login_time=login_time-INTERVAL '1 day',logout_time=logout_time-INTERVAL '1 day',scheduled_shift_start=scheduled_shift_start-INTERVAL '1 day',scheduled_shift_end=scheduled_shift_end-INTERVAL '1 day' WHERE id=40;UPDATE patrol_schedules SET scheduled_date=scheduled_date-1 WHERE site_id=4;UPDATE guard_operational_runtime SET activated_at=NOW()-INTERVAL '3 days',last_success_at=NULL");
   await svc.reconcile();const obs=(await pool.query('SELECT o.*,gs.scheduled_shift_start,gs.scheduled_shift_end FROM guard_operational_patrol_observations o JOIN guard_sessions gs ON gs.id=o.session_id WHERE o.guard_id=4')).rows;
   assert.equal(obs.length,1);assert.equal(obs[0].session_id,40);assert.equal(obs[0].site_id,4);
   const time=(await pool.query("SELECT EXTRACT(HOUR FROM $1::timestamptz AT TIME ZONE 'Europe/Athens')::integer AS hour",[obs[0].scheduled_at])).rows[0];assert.equal(time.hour,1);
   const h=(await pool.query("SELECT * FROM guard_operational_history WHERE guard_id=4 AND reason_code='PATROL_MISSED' AND ended_at IS NULL")).rows[0];assert.ok(h);assert.equal(h.session_id,40);assert.ok(h.started_at>h.source_started_at);
   await pool.query("INSERT INTO patrol_logs(site_id,guard_id,session_id,schedule_id,schedule_type,scheduled_at,completion_status) SELECT 4,4,40,schedule_id,'manual',scheduled_at AT TIME ZONE 'Europe/Athens','completed_late' FROM guard_operational_patrol_observations WHERE guard_id=4");await svc.reconcile();assert.equal((await pool.query('SELECT ended_at FROM guard_operational_history WHERE id=$1',[h.id])).rows[0].ended_at!==null,true);
  });
  await t.test('short-lived events after downtime preserve authoritative and captured time independently of assessment duration',async()=>{
   const event=(await pool.query("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status,trigger_time,resolved_time) VALUES(1,2,2,20,'resolved',NOW()-INTERVAL '4 hours 8 seconds',NOW()-INTERVAL '4 hours') RETURNING *")).rows[0];
   // Synthetic durable receipts model a Backend offline for four hours. Source
   // facts/receipt times precede processing, never the observed assessment interval.
   await pool.query("INSERT INTO guard_operational_source_events(source_type,payload,captured_at) VALUES('incident',$1::jsonb||jsonb_build_object('status','active'),$2),('incident',$1::jsonb,$3)",[JSON.stringify({...event,status:'resolved'}),event.trigger_time,event.resolved_time]);
   const restart=execFileSync(process.execPath,['-e',`const{Pool}=require('pg');const{createGuardOperationalService}=require('./operations/guard-operational');const p=new Pool({connectionString:process.env.TEST_DATABASE_URL,options:'-c search_path=${schema}'});createGuardOperationalService({pool:p}).reconcile().then(x=>{if(!x)throw Error('reconcile failed');console.log('processed');return p.end()}).catch(()=>process.exit(1))`],{cwd:path.join(__dirname,'..'),env:process.env,timeout:15000,encoding:'utf8'});assert.equal(restart.trim(),'processed');
   let h=(await request('/guards/operational/history?guard_id=2&limit=50')).data.items.find(h=>String(h.incident_id)===String(event.id));assert.ok(h);
   assert.equal(h.source_duration_seconds,8);assert.equal(h.captured_transition_duration_seconds,8);assert.ok(h.assessment_duration_seconds<2);assert.ok(new Date(h.started_at)>new Date(h.source_end_captured_at));assert.equal(h.source_end_basis,'incident_resolution');
   const unknown=(await pool.query("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status,trigger_time) VALUES(1,2,2,20,'resolved',NOW()-INTERVAL '1 hour') RETURNING *")).rows[0];
   await pool.query("INSERT INTO guard_operational_source_events(source_type,payload,captured_at) VALUES('incident',$1::jsonb||jsonb_build_object('status','active'),NOW()-INTERVAL '50 minutes 12 seconds'),('incident',$1::jsonb,NOW()-INTERVAL '50 minutes')",[JSON.stringify(unknown)]);await svc.reconcile();
   h=(await request('/guards/operational/history?guard_id=2&limit=50')).data.items.find(h=>String(h.incident_id)===String(unknown.id));assert.equal(h.source_ended_at,null);assert.equal(h.source_duration_seconds,null);assert.equal(h.captured_transition_duration_seconds,12);assert.ok(h.assessment_duration_seconds<2);
   const delayed=(await pool.query("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status,trigger_time) VALUES(1,2,2,20,'active',NOW()-INTERVAL '3 hours') RETURNING *")).rows[0];
   await pool.query("INSERT INTO guard_operational_source_events(source_type,payload,captured_at) VALUES('incident',$1::jsonb,NOW()-INTERVAL '1 hour')",[JSON.stringify(delayed)]);await svc.reconcile();
   h=(await request('/guards/operational/history?guard_id=2&limit=50')).data.items.find(h=>String(h.incident_id)===String(delayed.id));assert.equal(h.source_duration_seconds,null);assert.ok(new Date(h.observed_at)-new Date(h.source_start_captured_at)>3590000);assert.ok(h.assessment_duration_seconds<2);
   await pool.query("UPDATE incidents SET status='resolved',resolved_time=clock_timestamp() WHERE id=$1",[delayed.id]);await svc.reconcile();
  });
  await t.test('functional calendar eligibility, ownership reassessment and late receipts never falsely attribute Attention',async()=>{
   await pool.query(`INSERT INTO sites(id,company_id,name) VALUES(900,1,'Eligibility fixture');INSERT INTO guards VALUES(900,900,'Eligible owner','standard'),(901,900,'Replacement owner','standard');INSERT INTO patrol_points VALUES(900,true);
    INSERT INTO guard_sessions(id,guard_id,site_id,scheduled_shift_start,scheduled_shift_end) VALUES(900,900,900,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '4 hours',(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '4 hours');
    INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 9000000,900,900,'manual',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '10 minutes')::date,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '10 minutes')::time`);
   const settle=async()=>{for(let i=0;i<5;i++)assert.ok(await svc.reconcile());};
   const active=async()=>Number((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE site_id=900 AND severity='attention' AND ended_at IS NULL")).rows[0].count);
   const correct=async()=>pool.query("INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value) VALUES(1,900,'manual-missed-9000000','outcome','MISSED')");
   await settle();assert.equal(await active(),1);
   const original=(await pool.query("SELECT * FROM guard_operational_history WHERE site_id=900 AND ended_at IS NULL")).rows[0];
   // Model a materialized occurrence waiting behind the bounded discovery queue.
   // Receipts still wake final observation evaluation; discovery classification
   // is deliberately deferred, proving the independent last-write safety gate.
   const deferredPool={connect:async()=>{const c=await pool.connect();return {query:(sql,args)=>sql.startsWith('UPDATE guard_operational_occurrences SET priority=0,next_assessment_at=GREATEST')?c.query('SELECT 1'):c.query(sql,args),release:()=>c.release()};}};
   const deferred=createGuardOperationalService({pool:deferredPool,logger:{error:()=>{}}});
   const interval=(await pool.query("INSERT INTO company_inactive_intervals(company_id,started_at,ended_at) VALUES(1,NOW()-INTERVAL '20 minutes',NOW()-INTERVAL '5 minutes') RETURNING id")).rows[0].id;
   await correct();assert.ok(await deferred.reconcile());assert.equal(await active(),0,'final evaluation blocks calendar-ineligible observation before rediscovery');await settle();
   const ended=(await pool.query('SELECT * FROM guard_operational_history WHERE id=$1',[original.id])).rows[0];assert.ok(ended.ended_at);assert.equal(ended.source_ended_at,null);assert.equal(ended.source_started_at.getTime(),original.source_started_at.getTime());
   await correct();await settle();assert.equal(await active(),0,'late MISSED cannot override inactive calendar');
   await pool.query("UPDATE company_inactive_intervals SET ended_at=started_at WHERE id=$1",[interval]);await settle();assert.equal(await active(),1,'eligibility restored');
   await pool.query("UPDATE guard_sessions SET scheduled_shift_end=scheduled_shift_start WHERE id=900");await correct();await settle();assert.equal(await active(),0,'zero valid owners');
   await pool.query("INSERT INTO guard_sessions(id,guard_id,site_id,scheduled_shift_start,scheduled_shift_end) VALUES(901,901,900,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '4 hours',(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '4 hours')");await settle();assert.equal(await active(),1);assert.equal((await pool.query("SELECT guard_id FROM guard_operational_history WHERE site_id=900 AND ended_at IS NULL")).rows[0].guard_id,901);
   await pool.query("UPDATE guard_sessions SET scheduled_shift_end=(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '4 hours' WHERE id=900");await correct();await settle();assert.equal(await active(),0,'ambiguous owners never get Attention');
   await pool.query("INSERT INTO patrol_logs(site_id,guard_id,session_id,schedule_id,schedule_type,scheduled_at,completion_status) SELECT 900,900,900,id,'manual',scheduled_date+scheduled_time,'completed_late' FROM patrol_schedules WHERE id=9000000");await correct();await settle();assert.equal(await active(),0,'completion followed by correction cannot reactivate ambiguity');
   await pool.query("INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 9000001,900,900,'manual',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '2 minutes')::date,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '2 minutes')::time");
   const fallback=(await pool.query("INSERT INTO patrol_logs(site_id,guard_id,session_id,schedule_id,schedule_type,scheduled_at,completion_status) SELECT 900,900,900,id,'manual',scheduled_date+scheduled_time,'completed_late' FROM patrol_schedules WHERE id=9000001 RETURNING id")).rows[0].id;
   await settle();assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE source_key=$1",['log:'+fallback])).rows[0].count,'0','unmaterialized late log cannot bypass ambiguous ownership');
   await pool.query("UPDATE patrol_schedules SET active=false WHERE id=9000001");
   await pool.query("UPDATE guard_sessions SET scheduled_shift_end=scheduled_shift_start WHERE id=900");await settle();assert.equal(await active(),1);
   await pool.query("UPDATE guards SET access_mode='read_only' WHERE id=901");await correct();await settle();assert.equal(await active(),0,'guard loses eligible access mode');
   await pool.query("UPDATE guards SET access_mode='standard' WHERE id=901");await settle();assert.equal(await active(),1);
   await pool.query('UPDATE guard_sessions SET guard_id=900 WHERE id=901');await correct();await settle();assert.equal(await active(),1);assert.equal((await pool.query("SELECT guard_id FROM guard_operational_history WHERE site_id=900 AND ended_at IS NULL")).rows[0].guard_id,900,'same-session ownership reassignment closes prior guard assessment');
   // Random completion receipts may omit scheduled_at; verify against their
   // authoritative occurrence before discovery creates an observation.
   await pool.query("INSERT INTO random_patrol_days VALUES(900,1,900,900,'Europe/Athens'),(901,1,900,900,'America/New_York');INSERT INTO random_patrol_occurrences VALUES(900,1,900,900,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '3 minutes'),(901,1,900,901,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '3 minutes')");
   const randomLogs=(await pool.query("INSERT INTO patrol_logs(site_id,guard_id,session_id,random_occurrence_id,schedule_type,completion_status) VALUES(900,900,901,900,'random','completed_late'),(900,900,901,901,'random','completed_late') RETURNING id,random_occurrence_id")).rows;
   await settle();for(const log of randomLogs)assert.equal((await pool.query('SELECT COUNT(*) FROM guard_operational_history WHERE source_key=$1',['log:'+log.id])).rows[0].count,log.random_occurrence_id==='900'?'1':'0','Random late fallback uses source coordinate and validated timezone');
   await pool.query('UPDATE patrol_points SET active=false WHERE id=900');await correct();await settle();assert.equal(await active(),0,'disabled point cannot be reactivated by receipt');
   await pool.query('UPDATE patrol_points SET active=true WHERE id=900');await settle();assert.equal(await active(),1);
   await pool.query("UPDATE patrol_schedules SET active=false WHERE id=9000000");await correct();await settle();assert.equal(await active(),0);
   assert.deepEqual((await pool.query('SELECT source_started_at,observed_at,started_at FROM guard_operational_history WHERE id=$1',[original.id])).rows[0],{source_started_at:original.source_started_at,observed_at:original.observed_at,started_at:original.started_at});
   console.log('OPERATIONAL_ELIGIBILITY_EVIDENCE',JSON.stringify({productionCalendarFunction:true,ineligibleClosesAssessment:true,sourceEndUnknown:true,lateCorrectionBlocked:true,zeroOwnersBlocked:true,reassignmentConfirmed:true,ambiguityBlocked:true,completionReceiptBlocked:true,pointDisabledBlocked:true,historyPreserved:true}));
  });
  await t.test('10,000 completed observations drain in bounded progressing batches; new Panic precedes the backlog; later corrections wake terminal records',async()=>{
   await pool.query("CREATE INDEX fixture_completed_lookup ON patrol_logs(site_id,schedule_id,schedule_type,scheduled_at);CREATE INDEX fixture_correction_lookup ON patrol_corrections(company_id,site_id,occurrence_key,corrected_at DESC,id DESC)");
   await pool.query(`INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time)
    SELECT 1000000+n,2,1,'manual',((NOW()-INTERVAL '2 days'+n*INTERVAL '1 second') AT TIME ZONE 'Europe/Athens')::date,((NOW()-INTERVAL '2 days'+n*INTERVAL '1 second') AT TIME ZONE 'Europe/Athens')::time FROM generate_series(1,10000) n;
    UPDATE guard_sessions SET scheduled_shift_start=(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '3 days',scheduled_shift_end=(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '1 day' WHERE id=20;
    UPDATE guard_operational_discovery_progress SET last_id=1010000 WHERE stream='schedules';
    UPDATE guard_operational_source_events SET processed_at=clock_timestamp() WHERE processed_at IS NULL AND source_type='schedule' AND (payload->>'id')::bigint>=1000000;`);
   await pool.query(`INSERT INTO guard_operational_patrol_observations(company_id,source_key,guard_id,site_id,session_id,schedule_id,schedule_type,scheduled_at,missed_at,correction_key)
    SELECT 1,'scale:'||n,2,2,20,1000000+n,'manual',NOW()-INTERVAL '2 days'+n*INTERVAL '1 second',NOW()-INTERVAL '1 day','manual-missed-'||(1000000+n) FROM generate_series(1,10000) n;
    INSERT INTO patrol_logs(site_id,guard_id,session_id,schedule_id,schedule_type,scheduled_at,completion_status,patrol_time)
    SELECT site_id,guard_id,session_id,schedule_id,'manual',scheduled_at AT TIME ZONE 'Europe/Athens','completed',scheduled_at+INTERVAL '5 minutes' FROM guard_operational_patrol_observations WHERE source_key LIKE 'scale:%';
    UPDATE guard_operational_source_events SET processed_at=clock_timestamp() WHERE processed_at IS NULL AND source_type='patrol' AND (payload->>'schedule_id')::bigint>=1000000;`);
   const panic=(await pool.query("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status) VALUES(1,2,2,20,'active') RETURNING id")).rows[0].id;
   const before=Date.now();let work=await svc.reconcile();assert.ok(work);assert.ok(work.critical>=1);assert.ok(work.observations<=200);assert.ok(Date.now()-before<50000);
   assert.ok((await pool.query('SELECT id FROM guard_operational_history WHERE incident_id=$1 AND ended_at IS NULL',[panic])).rowCount);assert.ok((await pool.query("SELECT COUNT(*) FROM guard_operational_patrol_observations WHERE source_key LIKE 'scale:%' AND last_evaluated_at IS NULL")).rows[0].count>=9800);
   await pool.query("INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value) VALUES(1,2,'manual-missed-1010000','outcome','MISSED')");work=await svc.reconcile();assert.ok(work.observations<=200);assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE source_key='scale:10000' AND ended_at IS NULL")).rows[0].count,'1');
   assert.ok(Number((await pool.query("SELECT COUNT(*) FROM guard_operational_patrol_observations WHERE source_key LIKE 'scale:%' AND last_evaluated_at IS NULL")).rows[0].count)>9000);
   await pool.query("INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value) VALUES(1,2,'manual-missed-1010000','outcome','COMPLETED')");await svc.reconcile();assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE source_key='scale:10000' AND ended_at IS NULL")).rows[0].count,'0');
   let passes=3;
   while(Number((await pool.query("SELECT COUNT(*) FROM guard_operational_patrol_observations WHERE source_key LIKE 'scale:%' AND last_evaluated_at IS NULL")).rows[0].count)>0){assert.ok(passes++<55);work=await svc.reconcile();assert.ok(work);assert.ok(work.observations<=200);}
   assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_patrol_observations WHERE source_key LIKE 'scale:%' AND terminal_at IS NOT NULL AND next_evaluation_at IS NULL")).rows[0].count,'10000');
   assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE source_type='patrol' AND source_key LIKE 'scale:%' AND source_key<>'scale:10000'")).rows[0].count,'0');
   work=await svc.reconcile();assert.equal(work.observations,0);const checkpoint=(await pool.query('SELECT clock_timestamp() AS t')).rows[0].t;
   work=await createGuardOperationalService({pool,logger:{error:()=>{}}}).reconcile();assert.equal(work.observations,0);assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_patrol_observations WHERE source_key LIKE 'scale:%' AND last_evaluated_at>$1",[checkpoint])).rows[0].count,'0');
   await pool.query("INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value) VALUES(2,3,'manual-missed-1000001','outcome','MISSED')");await svc.reconcile();assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE source_key='scale:1'")).rows[0].count,'0');
   await pool.query("INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value) VALUES(1,2,'manual-missed-1000001','outcome','MISSED')");work=await svc.reconcile();assert.equal(work.observations,1);assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE source_key='scale:1' AND ended_at IS NULL")).rows[0].count,'1');
   await pool.query("INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value) VALUES(1,2,'manual-missed-1000001','outcome','COMPLETED')");await svc.reconcile();assert.equal((await pool.query("SELECT COUNT(*) FROM guard_operational_history WHERE source_key='scale:1' AND ended_at IS NULL")).rows[0].count,'0');await pool.query("UPDATE incidents SET status='resolved',resolved_time=clock_timestamp() WHERE id=$1",[panic]);await svc.reconcile();
   console.log('OPERATIONAL_SCALE_EVIDENCE',JSON.stringify({completedObservations:10000,passes,maxBatch:200,reprocessedWithoutChange:0,totalMilliseconds:Date.now()-before,newPanicVisibleInFirstPass:true,lateCorrectionReopened:true,correctionVisibleDuringBacklog:true}));
  });
  await t.test('coverage ambiguity is aggregate, distinct and tenant scoped, never assigned to a guard',async()=>{
   // A second actual scheduled-session owner conflicts with Guard Alpha.
   await pool.query("UPDATE guard_sessions SET scheduled_shift_end=(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '1 hour' WHERE id=11;INSERT INTO patrol_schedules(site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 1,1,'manual',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '2 minutes')::date,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '2 minutes')::time");await svc.reconcile();
   const first=await svc.current(1),second=await svc.current(2);assert.equal(first.coverage.status,'limited');assert.ok(first.coverage.ambiguous_patrols>0);assert.equal(second.coverage.ambiguous_patrols,0);assert.equal(second.coverage.status,'no_known_ambiguity');assert.ok(!first.guards.some(g=>g.causes.some(c=>c.reason_code==='AMBIGUOUS_OWNER')));
   const slot=(await pool.query("SELECT * FROM patrol_schedules WHERE site_id=1 AND schedule_type='manual' ORDER BY id DESC LIMIT 1")).rows[0];
   await pool.query("INSERT INTO patrol_logs(site_id,guard_id,session_id,schedule_id,schedule_type,scheduled_at,completion_status) SELECT 1,1,10,id,'manual',scheduled_date+scheduled_time,'completed' FROM patrol_schedules WHERE id=$1",[slot.id]);await svc.reconcile();const completed=await svc.current(1);assert.equal(completed.coverage.ambiguous_patrols,first.coverage.ambiguous_patrols-1);
   await pool.query("INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value) VALUES(1,1,$1,'outcome','MISSED')",['manual-missed-'+slot.id]);await svc.reconcile();assert.equal((await svc.current(1)).coverage.ambiguous_patrols,first.coverage.ambiguous_patrols);

  });
  await t.test('source reconciliation retains capture boundaries even when the close receipt is behind its bounded batch',async()=>{
   const h=(await pool.query('SELECT id FROM guard_operational_history WHERE incident_id=$1 AND ended_at IS NULL',[incidentId])).rows[0];assert.ok(h);
   await pool.query("INSERT INTO guard_operational_source_events(source_type,payload) SELECT 'incident',jsonb_build_object('id',9000000+n,'company_id',1,'site_id',2,'guard_ref',NULL,'status','resolved') FROM generate_series(1,250) n");
   await pool.query("UPDATE incidents SET status='resolved',resolved_time=clock_timestamp() WHERE id=$1",[incidentId]);await svc.reconcile();
   const result=(await pool.query("SELECT ended_at IS NOT NULL AS closed,source_end_captured_at=(SELECT MIN(e.captured_at) FROM guard_operational_source_events e WHERE e.source_type='incident' AND e.payload->>'id'=$1::text AND e.payload->>'status'='resolved') AS captured FROM guard_operational_history WHERE id=$2",[incidentId,h.id])).rows[0];assert.equal(result.closed,true);assert.equal(result.captured,true);
   assert.ok(Number((await pool.query('SELECT COUNT(*) FROM guard_operational_source_events WHERE processed_at IS NULL')).rows[0].count)>0);await svc.reconcile();
   assert.equal((await pool.query('SELECT COUNT(*) FROM guard_operational_history WHERE incident_id=$1',[incidentId])).rows[0].count,'1');
  });
  await t.test('complete incremental discovery from 10,000 real recurring source occurrences: durable cursors, bounded growth, restart, late sources/corrections and tenant coverage',async()=>{
   const {OCCURRENCES_SQL,OWNERS_SQL,COVERAGE_SQL}=require('../operations/guard-operational-discovery');
   // These are actual source schedules/sessions/logs, never preconstructed
   // observations or materialized occurrences. Past source receipts are seeded as
   // processed to model historical records that exist when recovery starts.
   await pool.query(`UPDATE guard_operational_runtime SET activated_at=NOW()-INTERVAL '10020 hours';
    INSERT INTO sites(id,company_id,name) VALUES(5,1,'Discovery History'),(6,2,'Ambiguous Other Tenant');INSERT INTO guards VALUES(5,5,'Discovery Guard','standard'),(6,6,'Other Shift A','standard'),(7,6,'Other Shift B','standard');INSERT INTO patrol_points VALUES(5,true),(6,true);
    INSERT INTO guard_sessions(id,guard_id,site_id,login_time,logout_time,scheduled_shift_start,scheduled_shift_end)
    SELECT 100000+n,5,5,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '9999 hours 30 minutes'+n*INTERVAL '8 hours',CASE WHEN n<1249 THEN (NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '9999 hours 30 minutes'+(n+1)*INTERVAL '8 hours' END,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '9999 hours 30 minutes'+n*INTERVAL '8 hours',(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '9999 hours 30 minutes'+(n+1)*INTERVAL '8 hours' FROM generate_series(0,1249) n;
    INSERT INTO guard_sessions(id,guard_id,site_id,scheduled_shift_start,scheduled_shift_end,scheduled_shift_start_at,scheduled_shift_end_at) SELECT 200000+n,6+n,6,(NOW() AT TIME ZONE 'America/New_York')-INTERVAL '9 hours 30 minutes',(NOW() AT TIME ZONE 'America/New_York')+INTERVAL '30 minutes',NOW()-INTERVAL '9 hours 30 minutes',NOW()+INTERVAL '30 minutes' FROM generate_series(0,1) n;
    UPDATE guard_operational_source_events SET processed_at=clock_timestamp() WHERE processed_at IS NULL AND source_type='session' AND (payload->>'site_id')::integer IN(5,6);`);
   const recurring=(await pool.query("INSERT INTO patrol_schedules(site_id,patrol_point_id,schedule_type,interval_hours,start_time,created_at) SELECT 5,5,'recurring',1,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '9999 hours 30 minutes')::time,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '9999 hours 30 minutes') AT TIME ZONE 'Europe/Athens' RETURNING id")).rows[0].id;
   await pool.query(`INSERT INTO patrol_logs(site_id,guard_id,session_id,schedule_id,schedule_type,scheduled_at,completion_status,patrol_time)
    SELECT 5,5,100000+FLOOR(n/8),ps.id,'recurring',(ps.created_at AT TIME ZONE 'Europe/Athens')::date+ps.start_time+n*INTERVAL '1 hour','completed',((ps.created_at AT TIME ZONE 'Europe/Athens')::date+ps.start_time+n*INTERVAL '1 hour'+INTERVAL '5 minutes') AT TIME ZONE 'Europe/Athens' FROM patrol_schedules ps CROSS JOIN generate_series(0,9999) n WHERE ps.id=${recurring};
    UPDATE guard_operational_source_events SET processed_at=clock_timestamp() WHERE processed_at IS NULL AND source_type='patrol' AND (payload->>'site_id')::integer=5;
    INSERT INTO random_patrol_days VALUES(10000,2,6,6,'America/New_York');INSERT INTO random_patrol_occurrences SELECT 10000+n,2,6,10000,(NOW() AT TIME ZONE 'America/New_York')-INTERVAL '9 hours 30 minutes'+n*INTERVAL '1 hour' FROM generate_series(0,9) n;`);
   assert.equal((await pool.query('SELECT COUNT(*) FROM guard_operational_occurrences WHERE schedule_id=$1',[recurring])).rows[0].count,'0');
   const panic=(await pool.query("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status) VALUES(1,5,5,101249,'active') RETURNING id")).rows[0].id;
   const started=Date.now(),metrics=[];let passes=0,totalSlots=0,maxMs=0;
   const run=async service=>{const time=Date.now(),work=await service.reconcile();assert.ok(work);maxMs=Math.max(maxMs,Date.now()-time);const d=work.discovery;assert.ok(d.slotsExpanded<=200&&d.catalogRows<=400&&d.assessed<=200&&d.ownerCandidates<=400&&d.rescanRows<=200);metrics.push(d);totalSlots+=d.slotsExpanded;passes++;return work;};
   await run(svc);assert.ok((await pool.query('SELECT id FROM guard_operational_history WHERE incident_id=$1 AND ended_at IS NULL',[panic])).rowCount);assert.ok(Number((await pool.query('SELECT COUNT(*) FROM guard_operational_occurrences WHERE schedule_id=$1',[recurring])).rows[0].count)<=200);
   const count=async()=>Number((await pool.query('SELECT COUNT(*) FROM guard_operational_patrol_observations WHERE schedule_id=$1 AND last_evaluated_at IS NOT NULL',[recurring])).rows[0].count);
   const restarted={reconcile:async()=>JSON.parse(execFileSync(process.execPath,['-e',`const{Pool}=require('pg');const{createGuardOperationalService}=require('./operations/guard-operational');const p=new Pool({connectionString:process.env.TEST_DATABASE_URL,options:'-c search_path=${schema}'});createGuardOperationalService({pool:p}).reconcile().then(w=>{if(!w)throw Error('recovery failed');console.log(JSON.stringify(w));return p.end()}).catch(()=>process.exit(1))`],{cwd:path.join(__dirname,'..'),env:process.env,timeout:65000,encoding:'utf8'}))};
   while(await count()<10000){assert.ok(passes<70,JSON.stringify({passes,count:await count(),last:metrics.at(-1),slots:totalSlots}));if(passes%10===0)console.log('DISCOVERY_PROGRESS',JSON.stringify({passes,count:await count(),slots:totalSlots,last:metrics.at(-1)}));await run(passes===3?restarted:svc);}
   for(let i=0;i<4;i++)await run(svc);
   assert.equal((await pool.query('SELECT COUNT(*) FROM guard_operational_occurrences WHERE schedule_id=$1',[recurring])).rows[0].count,'10000');assert.equal(await count(),10000);
   assert.equal(totalSlots,10000);assert.equal((await svc.current(1)).coverage.ambiguous_patrols>=0,true);assert.equal((await svc.current(2)).coverage.ambiguous_patrols,10);
   const warm=await run(createGuardOperationalService({pool,logger:{error:()=>{}}}));assert.deepEqual(warm.discovery,{catalogRows:0,scheduleJobs:0,slotsExpanded:0,generated:0,rescanRows:0,assessed:0,ownerCandidates:0});
   const target=(await pool.query('SELECT * FROM guard_operational_occurrences WHERE schedule_id=$1 ORDER BY local_at LIMIT 1',[recurring])).rows[0];
   await pool.query("INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value) VALUES(1,5,$1,'outcome','MISSED')",[target.correction_key]);const corrected=await run(svc);assert.equal(corrected.discovery.assessed,1);assert.equal(corrected.discovery.slotsExpanded,0);assert.ok((await pool.query('SELECT id FROM guard_operational_history WHERE company_id=1 AND source_key=$1 AND ended_at IS NULL',[target.source_key])).rowCount);
   await pool.query("INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value) VALUES(1,5,$1,'outcome','COMPLETED')",[target.correction_key]);await run(svc);assert.equal((await pool.query('SELECT id FROM guard_operational_history WHERE company_id=1 AND source_key=$1 AND ended_at IS NULL',[target.source_key])).rowCount,0);
   // Lower source ID commits after a higher keyset watermark: its transactional
   // receipt must still register it; an ID-only polling cursor would lose it.
   const late=await pool.connect();await late.query('BEGIN');await late.query("INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 400000,5,5,'manual',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '4 minutes')::date,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '4 minutes')::time");
   await pool.query("INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 500000,5,5,'manual',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '3 minutes')::date,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '3 minutes')::time");await run(svc);
   try{await late.query('COMMIT');}finally{late.release();}await run(svc);assert.equal((await pool.query('SELECT COUNT(*) FROM guard_operational_occurrences WHERE schedule_id=400000')).rows[0].count,'1');
   const activeBefore=(await pool.query('SELECT COUNT(*) FROM guard_operational_history WHERE guard_id=5 AND ended_at IS NULL')).rows[0].count;assert.ok(Number(activeBefore)>1);
   // Relevant ownership changes recheck only the small affected window; they do
   // not reset or reconstruct the 10,000 old source slots.
   await pool.query("INSERT INTO guards VALUES(8,5,'New ambiguity owner','standard');INSERT INTO guard_sessions(id,guard_id,site_id,scheduled_shift_start,scheduled_shift_end) SELECT 300000,8,5,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '10 minutes',(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '1 hour'");const windowChange=await run(svc);assert.equal(windowChange.discovery.slotsExpanded,0);assert.ok(windowChange.discovery.rescanRows<=3);assert.equal((await pool.query('SELECT owner_count FROM guard_operational_occurrences WHERE schedule_id=400000')).rows[0].owner_count,2);assert.ok((await pool.query('SELECT id FROM guard_operational_history WHERE incident_id=$1 AND ended_at IS NULL',[panic])).rowCount);
   await pool.query("UPDATE guard_sessions SET scheduled_shift_end=(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '5 minutes' WHERE id=300000");await run(svc);assert.equal((await pool.query('SELECT owner_count FROM guard_operational_occurrences WHERE schedule_id=400000')).rows[0].owner_count,1);
   await pool.query("UPDATE patrol_schedules SET scheduled_time=scheduled_time+INTERVAL '20 seconds' WHERE id=400000");const scheduleChange=await run(svc);assert.ok(scheduleChange.discovery.slotsExpanded<=1);assert.equal((await pool.query('SELECT COUNT(*) FROM guard_operational_occurrences WHERE schedule_id=400000')).rows[0].count,'2');

   const plans={};const plan=async(name,sql,params)=>{plans[name]=(await pool.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+sql,params)).rows[0]['QUERY PLAN'][0];};
   const cursor=(await pool.query('SELECT next_local_at::text AS at FROM guard_operational_discovery_jobs WHERE schedule_id=$1',[recurring])).rows[0].at;
   await pool.query('ANALYZE guard_sessions;ANALYZE guard_operational_occurrences;ANALYZE patrol_schedules');
   await plan('bounded_historical_page',OCCURRENCES_SQL,[recurring,target.local_at,200]);await plan('steady_due_index','SELECT id FROM guard_operational_occurrences WHERE next_assessment_at<=clock_timestamp() ORDER BY priority,next_assessment_at,id LIMIT 200',[]);
   await plan('steady_schedule_cursor',OCCURRENCES_SQL,[recurring,cursor,200]);await plan('owner_range_lookup',require('../operations/guard-operational-discovery').OWNERS_SQL,[1,5,target.scheduled_at]);await plan('coverage_primary_key',COVERAGE_SQL,[2]);await plan('source_catalog_keyset','SELECT id FROM patrol_schedules WHERE id>$1 ORDER BY id LIMIT 200',[500000]);
   const allNodes=node=>[node,...(node.Plans||[]).flatMap(allNodes)];const series=allNodes(plans.steady_schedule_cursor.Plan).filter(n=>n['Node Type']==='Function Scan');assert.ok(series.every(n=>(n['Actual Rows']||0)<=200));assert.equal(plans.bounded_historical_page.Plan['Actual Rows'],200);assert.ok(allNodes(plans.owner_range_lookup.Plan).some(n=>n['Index Name']==='guard_ops_session_window'));assert.equal(warm.discovery.slotsExpanded,0);assert.ok(maxMs<50000);
   const evidence={sourceOccurrences:10000,sourceKind:'real recurring schedules + 1250 real scheduled sessions + real completion logs',passes,totalSlotsExpanded:totalSlots,maximumSlotsPerPass:Math.max(...metrics.map(m=>m.slotsExpanded)),maximumOwnerCandidatesPerPass:Math.max(...metrics.map(m=>m.ownerCandidates)),steadyState:warm.discovery,restartPreservedProgress:true,recoveryUsedSeparateNodeProcess:true,lateLowIdRecovered:true,sourceWindowAndCalendarChangesBounded:true,lateCorrectionAssessedOne:true,tenant2AmbiguousOccurrences:10,newPanicVisibleInFirstPass:true,maximumPassMilliseconds:maxMs,totalMilliseconds:Date.now()-started,plans};
   if(process.env.AEGIS_DISCOVERY_EVIDENCE_FILE)fs.writeFileSync(process.env.AEGIS_DISCOVERY_EVIDENCE_FILE,JSON.stringify(evidence,null,2));console.log('OPERATIONAL_SOURCE_DISCOVERY_EVIDENCE',JSON.stringify({...evidence,plans:undefined}));
   await pool.query("UPDATE incidents SET status='resolved',resolved_time=clock_timestamp() WHERE id=$1",[panic]);await svc.reconcile();
  });
  await t.test('pool saturation and slow statements fail boundedly and release connections',async()=>{
   const single=new Pool({connectionString:url,options:`-c search_path=${schema}`,max:1});const held=await single.connect();
   try{const before=Date.now();await assert.rejects(connectBounded(single),/OPS_POOL_DEADLINE/);assert.ok(Date.now()-before<6500);}
   finally{held.release();await new Promise(r=>setTimeout(r,25));}
   assert.equal(single.idleCount,1);
   try{await assert.rejects(readOnly(single,c=>c.query('SELECT pg_sleep(6)')),e=>e.code==='57014');assert.equal((await single.query('SELECT 1 AS ok')).rows[0].ok,1);}finally{await single.end();}
  });
  await t.test('isolated backup restores history, actions, runtime and pending source receipts',async()=>{
   const bin=process.env.AEGIS_PG_BIN;if(!bin)throw new Error('AEGIS_PG_BIN required for restore rehearsal');
   const temp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'aegis-ops-restore-'));const archive=path.join(temp,'isolated.sql');
   const restored=schema+'_restore';
   try{
    execFileSync(path.join(bin,'pg_dump'),['--dbname',url,'--schema',schema,'--inserts','--file',archive],{timeout:15000});
    const sql=fs.readFileSync(archive,'utf8').replaceAll(schema,restored).split('\n').filter(l=>!l.startsWith('\\')).join('\n');
    await admin.query(sql);
    for(const table of ['guard_operational_history','guard_operational_actions','guard_operational_runtime','guard_operational_source_events','guard_operational_discovery_progress','guard_operational_discovery_jobs','guard_operational_occurrences','guard_operational_coverage_totals','guard_operational_discovery_rescans']){
     const before=(await pool.query('SELECT COUNT(*) FROM '+table)).rows[0].count;const after=(await admin.query('SELECT COUNT(*) FROM '+restored+'.'+table)).rows[0].count;assert.equal(after,before);
    }
    assert.deepEqual((await pool.query('SELECT * FROM guard_operational_discovery_progress ORDER BY stream')).rows,(await admin.query('SELECT * FROM '+restored+'.guard_operational_discovery_progress ORDER BY stream')).rows);
   }finally{await admin.query('DROP SCHEMA IF EXISTS '+restored+' CASCADE');fs.rmSync(temp,{recursive:true,force:true});}
  });
 }finally{svc.stop();if(server)await new Promise(r=>server.close(r));await pool.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
});
