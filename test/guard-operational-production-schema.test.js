const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {Pool}=require('pg'),express=require('express');
const {createGuardOperationalService,RULES}=require('../operations/guard-operational');
const {registerGuardOperationalRoutes}=require('../operations/guard-operational-routes');
const {runMigrations}=require('../database/run-migrations');
const root=path.join(__dirname,'..'),url=process.env.TEST_DATABASE_URL;
// Schema-only pg_dump from production. All original columns/types/defaults,
// constraints, indexes, functions and triggers are retained; there are no rows.
const fixture=fs.readFileSync(path.join(__dirname,'fixtures/guard-operational-production-schema.sql'),'utf8');
test('complete production schema: migration, runtime, reassignment, missing ownership and tenant isolation',{skip:!url,timeout:90000},async t=>{
 assert.ok(['127.0.0.1','localhost','::1'].includes(new URL(url).hostname));
 const admin=new Pool({connectionString:url}),db='ops_schema_'+process.pid+'_'+Date.now();await admin.query('CREATE DATABASE '+db+' TEMPLATE template0');const isolated=new URL(url);isolated.pathname='/'+db;
 const pool=new Pool({connectionString:isolated.toString(),options:'-c timezone=UTC',max:8});let server;const errors=[];
 const service=createGuardOperationalService({pool,logger:{error:(...a)=>errors.push(a)}});
 const q=async(sql,args=[])=>(await pool.query(sql,args)).rows;
 const tick=async()=>{const work=await service.reconcile();assert.ok(work,JSON.stringify(errors));return work;};
 const settle=async()=>{for(let i=0;i<5;i++)await tick();};
 const count=async(sql,args=[])=>(await q(sql,args))[0].n;
 const sourceTables=['companies','sites','guards','guard_sessions','incidents','patrol_points','patrol_schedules','random_patrol_days','random_patrol_occurrences','patrol_logs','patrol_corrections','company_inactive_intervals','users'];
 const catalog=async()=>({triggers:await q(`SELECT c.relname AS table_name,t.tgname,pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal AND t.tgname NOT LIKE 'guard_ops_%' ORDER BY c.relname,t.tgname`),columns:await q(`SELECT table_name,column_name,data_type,udt_name,is_nullable,column_default,character_maximum_length,numeric_precision,numeric_scale FROM information_schema.columns WHERE table_schema='public' AND table_name=ANY($1) ORDER BY table_name,ordinal_position`,[sourceTables]),constraints:await q(`SELECT c.relname AS table_name,k.conname,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY($1) ORDER BY c.relname,k.conname`,[sourceTables]),indexes:await q(`SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public' AND tablename=ANY($1) AND indexname NOT LIKE 'guard_ops_%' ORDER BY tablename,indexname`,[sourceTables]),functions:await q(`SELECT p.oid::regprocedure::text AS signature,pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname NOT LIKE 'guard_ops_%' ORDER BY signature`)});
 try{
 await pool.query('DROP SCHEMA public CASCADE');await pool.query(fixture);await pool.query("SET search_path=public;SET check_function_bodies=on;SET timezone='UTC'");
 const before=await catalog();
  const assertSourceCatalog=async()=>{
   const actual=await catalog();
   // List only the approved additive migrations and compare the entire remaining catalog.
   const expectedTriggers=['site_analytics_guard_requirement_insert_delete','site_analytics_guard_requirement_update','site_analytics_site_requirement_insert','site_analytics_site_requirement_update','site_analytics_requirement_immutable','notification_email_exception_guard','notification_email_capture_shift','notification_email_capture_panic','notification_email_capture_test','shift_video_ownership','shift_video_audit_immutable','shift_video_audit_scope','shift_video_lease_scope','shift_video_inbox_changed','shift_video_report_ack','shift_video_company_policy_default','guard_attendance_instants'].sort();
   const expectedFunctions=['site_analytics_record_requirement(integer)','site_analytics_site_requirement_change()','site_analytics_guard_requirement_change()','site_analytics_requirement_immutable()','notification_email_exception_guard()','notification_email_capture()','reject_archived_site_operation()','protect_shift_video_ownership()','protect_shift_video_audit()','check_shift_video_child_scope()','notify_shift_video_inbox()','acknowledge_shift_video_inbox()','provision_default_shift_video_policy()','capture_guard_attendance_instants()'].sort();
   const archiveTriggers=actual.triggers.filter(r=>r.tgname==='archived_site_new_operation');
   assert.deepEqual(archiveTriggers.map(r=>r.table_name).sort(),['guard_sessions','guard_shifts','scheduled_shifts','incidents','guard_shift_reports','patrol_points','patrol_schedules','patrol_logs','patrol_scans','random_patrol_days','random_patrol_occurrences','operational_events','push_subscriptions'].sort());
   actual.triggers=actual.triggers.filter(r=>r.tgname!=='archived_site_new_operation');
   const newTriggers=actual.triggers.filter(r=>expectedTriggers.includes(r.tgname));
   const newFunctions=actual.functions.filter(r=>expectedFunctions.includes(r.signature));
   assert.deepEqual(newTriggers.map(r=>r.tgname).sort(),expectedTriggers);
   assert.deepEqual(newFunctions.map(r=>r.signature).sort(),expectedFunctions);
   assert.deepEqual(newTriggers.map(r=>r.table_name+':'+r.tgname).sort(),['guards:site_analytics_guard_requirement_insert_delete','guards:site_analytics_guard_requirement_update','sites:site_analytics_site_requirement_insert','sites:site_analytics_site_requirement_update','site_analytics_requirement_history:site_analytics_requirement_immutable','notification_email_exceptions:notification_email_exception_guard','operational_events:notification_email_capture_shift','incidents:notification_email_capture_panic','alert_events:notification_email_capture_test','shift_report_video_captures:shift_video_ownership','shift_report_video_audit:shift_video_audit_immutable','shift_report_video_audit:shift_video_audit_scope','shift_report_video_leases:shift_video_lease_scope','shift_report_video_captures:shift_video_inbox_changed','guard_shift_reports:shift_video_report_ack','companies:shift_video_company_policy_default','guard_sessions:guard_attendance_instants'].sort());
   assert.equal(newTriggers.find(r=>r.tgname==='guard_attendance_instants').definition,
     'CREATE TRIGGER guard_attendance_instants BEFORE INSERT OR UPDATE ON public.guard_sessions FOR EACH ROW EXECUTE FUNCTION capture_guard_attendance_instants()');
   const isAttendanceColumn = row => row.table_name === 'guard_sessions' &&
     ['attendance_login_at','attendance_logout_at'].includes(row.column_name);
   assert.deepEqual(actual.columns.filter(isAttendanceColumn), ['attendance_login_at','attendance_logout_at'].map(column_name=>({
     table_name:'guard_sessions',column_name,data_type:'timestamp with time zone',udt_name:'timestamptz',
     is_nullable:'YES',column_default:null,character_maximum_length:null,numeric_precision:null,numeric_scale:null,
   })));
   assert.deepEqual({...actual,
     columns:actual.columns.filter(r=>!isAttendanceColumn(r)),
     triggers:actual.triggers.filter(r=>!expectedTriggers.includes(r.tgname)),
     functions:actual.functions.filter(r=>!expectedFunctions.includes(r.signature)),
   },before);
  };assert.equal(before.columns.filter(c=>c.table_name==='guards'&&c.column_name==='company_id').length,0);assert.equal(before.columns.find(c=>c.table_name==='patrol_schedules'&&c.column_name==='created_at').data_type,'timestamp without time zone');
 await t.test('entire approved migration runner succeeds on exact schema, all existing source contracts remain unchanged',async()=>{
  const migrations=[...fs.readFileSync(path.join(root,'database/run-migrations.js'),'utf8').matchAll(/"(2026-[^"]+\.sql)"/g)].map(m=>m[1]);
  const guardMigration=migrations.indexOf('2026-12-05-guard-operational-intelligence.sql');
  assert.ok(guardMigration>=0);assert.ok(migrations.indexOf('2026-12-07-site-analytics-requirements.sql')>guardMigration);
  // The schema-only fixture predates Guard Intelligence. Never mark that or subsequent migrations applied without running them.
  for(const n of migrations.slice(0,guardMigration))await pool.query('INSERT INTO schema_migrations(name) VALUES($1)',[n]);
  const applied=async()=>await q('SELECT name,applied_at FROM schema_migrations ORDER BY name');
  await runMigrations(pool);const first=await applied();assert.deepEqual(first.map(r=>r.name),[...migrations].sort());
  await runMigrations(pool);assert.deepEqual(await applied(),first);
  await assertSourceCatalog();assert.equal(await count("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'guard_operational_%'"),10);
  assert.equal(await count("SELECT count(*)::int AS n FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname LIKE 'guard_ops_%' AND NOT i.indisvalid"),0);
 });
 await pool.query(`INSERT INTO companies(id,name,site_prefix,timezone) VALUES(1,'Synthetic tenant A','SYN','Europe/Athens'),(2,'Synthetic tenant B','TWO','Europe/Athens');
 INSERT INTO sites(id,company_id,name,site_number,site_code) VALUES(1,1,'Synthetic post',1,'SYN-001'),(2,2,'Other tenant post',1,'TWO-001'),(3,1,'Other same-tenant post',2,'SYN-002');
 INSERT INTO guards(id,full_name,username,site_id) VALUES(1,'Synthetic Guard','fixture-guard',1),(2,'Other Guard','fixture-other',2),(3,'Replacement Guard','fixture-replacement',1);
 INSERT INTO users(id,full_name,username,password_hash,company_id) VALUES(1,'Synthetic Admin','fixture-admin','synthetic-unusable-hash',1),(2,'Other Admin','fixture-admin2','synthetic-unusable-hash',2);
 INSERT INTO guard_sessions(id,guard_id,site_id,scheduled_shift_start,scheduled_shift_end) VALUES(1,1,1,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '4 hours',(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '4 hours');
 INSERT INTO patrol_points(id,site_id,point_name) VALUES(1,1,'Synthetic point');UPDATE guard_operational_runtime SET activated_at=NOW()-INTERVAL '1 day';`);
 let panic,history;
 await t.test('real incident/session/patrol/correction/random/calendar writers execute complete runtime paths',async()=>{
  await pool.query(`INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,scheduled_date,scheduled_time) SELECT 1,1,1,'manual',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '10 minutes')::date,((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '10 minutes')::time;
  INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,start_time,interval_hours) SELECT 2,1,1,'recurring',((NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '20 minutes')::time,1;
  INSERT INTO random_patrol_days(id,company_id,site_id,patrol_point_id,local_date,timezone,configured_count) VALUES(1,1,1,1,CURRENT_DATE,'Europe/Athens',1);
  INSERT INTO random_patrol_occurrences(id,random_patrol_day_id,company_id,site_id,patrol_point_id,sequence_number,scheduled_at) VALUES(1,1,1,1,1,1,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '5 minutes');`);
  panic=(await q("INSERT INTO incidents(company_id,site_id,guard_ref,guard_session_id,status,trigger_time) VALUES(1,1,1,1,'active',NOW()-INTERVAL '8 seconds') RETURNING id"))[0].id;
  await settle();assert.equal((await service.current(1)).guards.find(g=>g.guard_id===1).severity,'critical');assert.equal((await service.current(2)).guards.length,0);
  assert.ok(await count("SELECT count(*)::int AS n FROM guard_operational_history WHERE severity='attention'"));
  await pool.query(`INSERT INTO patrol_logs(site_id,guard_id,session_id,schedule_id,schedule_type,scheduled_at,completion_status) SELECT 1,1,1,id,'manual',scheduled_date+scheduled_time,'completed_late' FROM patrol_schedules WHERE id=1;
  INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value,reason,original_record,corrected_by) VALUES(1,1,'random-missed-1','outcome','COMPLETED','Synthetic correction only','{}',1);
  INSERT INTO company_inactive_intervals(company_id,started_at,ended_at) VALUES(1,NOW()-INTERVAL '2 hours',NOW()-INTERVAL '1 hour');UPDATE companies SET timezone='Europe/Athens' WHERE id=1;UPDATE patrol_points SET active=false WHERE id=1;`);
  await settle();await pool.query('UPDATE patrol_points SET active=true WHERE id=1');await settle();
  history=(await q('SELECT * FROM guard_operational_history WHERE incident_id=$1',[panic]))[0];assert.ok(history.source_started_at);assert.ok(history.source_start_captured_at);
 });
 await t.test('tenant reassignment immediately suppresses active exposure, closes attribution without resolving Panic, blocks delayed receipts',async()=>{
  await pool.query('UPDATE guards SET site_id=2 WHERE id=1');assert.equal((await service.current(1)).guards.filter(g=>g.guard_id===1).length,0);assert.equal((await service.current(2)).guards.filter(g=>g.guard_id===1).length,0);
  await pool.query("UPDATE incidents SET status='in_progress' WHERE id=$1",[panic]);await settle();assert.equal(await count('SELECT count(*)::int AS n FROM guard_operational_history WHERE guard_id=1 AND ended_at IS NULL'),0);
  const h=(await q('SELECT * FROM guard_operational_history WHERE id=$1',[history.id]))[0];assert.equal(h.resolution_reason,'ownership_invalidated');assert.equal(h.source_ended_at,null);assert.equal(h.source_started_at.toISOString(),history.source_started_at.toISOString());assert.equal(h.company_id,1);assert.equal((await q('SELECT status FROM incidents WHERE id=$1',[panic]))[0].status,'in_progress');
  await pool.query("INSERT INTO patrol_corrections(company_id,site_id,occurrence_key,field_name,corrected_value,reason,original_record,corrected_by) VALUES(1,1,'manual-missed-1','outcome','MISSED','Synthetic late correction','{}',1)");
  await settle();assert.equal(await count('SELECT count(*)::int AS n FROM guard_operational_history WHERE guard_id=1 AND ended_at IS NULL'),0);
  await assert.rejects(pool.query('UPDATE guard_operational_history SET company_id=2 WHERE id=$1',[history.id]),/OPERATIONAL_HISTORY_IMMUTABLE/);
 });
 await t.test('missing assignment, same-tenant Site moves preserve explicit session ownership; reassignment cannot create false attribution',async()=>{
  await pool.query('UPDATE guards SET site_id=NULL WHERE id=1');await settle();assert.equal(await count('SELECT count(*)::int AS n FROM guard_operational_history WHERE guard_id=1 AND ended_at IS NULL'),0);
  await pool.query('UPDATE guards SET site_id=3 WHERE id=1');await settle();assert.ok(await count("SELECT count(*)::int AS n FROM guard_operational_history WHERE guard_id=1 AND source_type='session' AND ended_at IS NULL"),'an explicit same-company session is not invalidated by an assigned-Site move');
  // Explicit guard_ref in the same tenant preserves unresolved Panic even when
  // the assigned Site differs; no Site-only inference is ever used.
  assert.equal((await service.current(1)).guards.find(g=>g.guard_id===1).severity,'critical');
  await pool.query('UPDATE guard_sessions SET guard_id=3 WHERE id=1');await settle();assert.equal((await service.current(1)).guards.some(g=>g.guard_id===1),false);
  await pool.query("INSERT INTO incidents(company_id,site_id,guard_ref,status) VALUES(1,1,2,'active')");await settle();assert.equal(await count('SELECT count(*)::int AS n FROM guard_operational_history WHERE company_id=1 AND guard_id=2'),0);
  await assert.rejects(pool.query('UPDATE sites SET company_id=2 WHERE id=1'),/company cannot be changed/);
 });
 await t.test('concurrent assignment cannot race assessment creation; post-commit reads never expose invalid ownership',async()=>{
  const c=await pool.connect();try{await c.query('BEGIN');await c.query("SELECT guard_ops_apply(1,3,1,1,'session','1','DUTY_SESSION','normal','Guard session',true)");const other=await pool.connect();try{await other.query('BEGIN');await other.query("SET LOCAL lock_timeout='100ms'");await assert.rejects(other.query('UPDATE guards SET site_id=2 WHERE id=3'),e=>e.code==='55P03');await other.query('ROLLBACK');}finally{other.release();}await c.query('COMMIT');}finally{c.release();}
  await pool.query('UPDATE guards SET site_id=2 WHERE id=3');assert.equal((await service.current(1)).guards.some(g=>g.guard_id===3),false);await settle();assert.equal(await count('SELECT count(*)::int AS n FROM guard_operational_history WHERE guard_id=3 AND ended_at IS NULL'),0);
 });
 await t.test('real history/ack/note SQL retains original tenant, denies new tenant, read-only and RBAC, no GET writes',async()=>{
  const app=express();app.use(express.json());let auth={user_id:1,full_name:'Synthetic Admin',effective_company_id:1,permissions:['guards.view','guards.manage']};registerGuardOperationalRoutes({app,pool,service,requireAuth:(req,_res,next)=>{req.auth=auth;next();}});server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base='http://127.0.0.1:'+server.address().port;
  const request=async(p,body)=>{const r=await fetch(base+p,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});return {status:r.status,data:await r.json()};};
  const rows=await request('/guards/operational/history?guard_id=1&state=completed&severity=critical&limit=1&from=2020-01-01T00:00:00Z&to=2030-01-01T00:00:00Z');assert.equal(rows.status,200);assert.ok(rows.data.items.every(h=>h.company_id===1));
  const endpoint='/guards/operational/history/'+history.id;assert.equal((await request(endpoint+'/acknowledge',{request_id:crypto.randomUUID()})).status,200);assert.equal((await request(endpoint+'/notes',{request_id:crypto.randomUUID(),note:'Synthetic historical note'})).status,200);assert.equal((await request(endpoint+'/actions')).status,200);
  auth={...auth,effective_company_id:2,user_id:2};assert.equal((await request(endpoint+'/notes',{request_id:crypto.randomUUID(),note:'Synthetic denied'})).status,404);assert.equal((await request('/guards/operational/history?company_id=1&guard_id=1')).data.items.length,0);
  // An assignment change can precede the next worker pass. Both current and
  // active-history read boundaries must suppress invalid attribution immediately.
  const second=(await q("INSERT INTO incidents(company_id,site_id,guard_ref,status) VALUES(2,2,2,'active') RETURNING id"))[0].id;await tick();
  auth={...auth,effective_company_id:2,user_id:2,permissions:['guards.view','guards.manage']};assert.ok((await request('/guards/operational/history?guard_id=2&state=active')).data.items.length);
  await pool.query('UPDATE guards SET site_id=NULL WHERE id=2');
  const ledgerSnapshot=async()=>JSON.stringify(await q(`SELECT (SELECT count(*) FROM guard_operational_history) AS history,(SELECT count(*) FROM guard_operational_actions) AS actions,(SELECT count(*) FROM guard_operational_source_events) AS receipts,(SELECT row_to_json(r) FROM guard_operational_runtime r) AS runtime`));const unchanged=await ledgerSnapshot();
  assert.equal((await request('/guards/operational/current')).data.operational.guards.some(g=>g.guard_id===2),false);assert.equal((await request('/guards/operational/history?guard_id=2&state=active')).data.items.length,0);assert.equal(await ledgerSnapshot(),unchanged,'GET never cleans up or writes the ledger');
  await settle();assert.ok((await request('/guards/operational/history?guard_id=2&state=completed')).data.items.some(h=>String(h.incident_id)===String(second)));
  auth={...auth,effective_company_id:1,user_id:1,access_mode:'read_only'};assert.equal((await request(endpoint+'/acknowledge',{request_id:crypto.randomUUID()})).status,403);auth={...auth,access_mode:'standard',permissions:[]};assert.equal((await request('/guards/operational/history')).status,403);
 });
 await t.test('ownership review is bounded before joins and durable across restart, with Panic priority during invalidation',async()=>{
  await pool.query("INSERT INTO guards(id,full_name,username,site_id) VALUES(4,'Synthetic scale guard','fixture-scale',1);INSERT INTO incidents(company_id,site_id,guard_ref,status) SELECT 1,1,4,'active' FROM generate_series(1,250)");
  await settle();assert.equal(await count('SELECT count(*)::int AS n FROM guard_operational_history WHERE guard_id=4 AND ended_at IS NULL'),250);
  const cursor=(await q("SELECT last_id FROM guard_operational_discovery_progress WHERE stream='ownership'"))[0].last_id;
  const restarted=createGuardOperationalService({pool,logger:{error:(...a)=>errors.push(a)}});assert.equal((await q("SELECT last_id FROM guard_operational_discovery_progress WHERE stream='ownership'"))[0].last_id,cursor);
  await pool.query("UPDATE guards SET site_id=2 WHERE id=4;UPDATE guards SET site_id=2 WHERE id=2;INSERT INTO incidents(company_id,site_id,guard_ref,status) VALUES(2,2,2,'active')");
  const work=await restarted.reconcile();assert.ok(work.critical>0);assert.ok(work.ownershipReviewed<=200);assert.equal((await service.current(1)).guards.some(g=>g.guard_id===4),false);
  for(let n=0;n<5;n++){const w=await restarted.reconcile();assert.ok(w.ownershipReviewed<=200);}assert.equal(await count('SELECT count(*)::int AS n FROM guard_operational_history WHERE guard_id=4 AND ended_at IS NULL'),0);assert.equal(await count('SELECT count(*)::int AS n FROM guard_operational_history WHERE guard_id=4'),250);
  await pool.query('ANALYZE guard_operational_history');await pool.query('SET enable_seqscan=off');const plan=(await q("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) WITH page AS MATERIALIZED(SELECT h.* FROM guard_operational_history h WHERE h.ended_at IS NULL AND h.id>0 ORDER BY h.id LIMIT 200) SELECT guard_ops_owner_valid(company_id,guard_id,site_id,session_id,source_type,incident_id) FROM page"))[0]['QUERY PLAN'][0];await pool.query('RESET enable_seqscan');assert.match(JSON.stringify(plan),/Index/);assert.equal(await count("SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname='public' AND indexname='guard_ops_ownership_review'"),1);assert.ok(plan.Plan['Actual Rows']<=200);console.log('OWNERSHIP_REVIEW_WORKLOAD_EVIDENCE',JSON.stringify({reviewedMaximum:200,materializedBeforeJoins:true,durableCursor:true,restart:true,newPanicPriority:true,invalidatedAssessmentsClosed:250,historyRetained:250,plan}));
 });
 await t.test('nullable production labels and missing recurring anchors do not break or invent assessments',async()=>{
  await pool.query("UPDATE sites SET name=NULL WHERE id=2;INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,start_time,interval_hours,created_at) VALUES(3,1,1,'recurring','00:00',1,NULL)");
  const id=(await q("INSERT INTO incidents(company_id,site_id,guard_ref,status) VALUES(2,2,2,'active') RETURNING id"))[0].id;await settle();assert.equal((await q('SELECT site_name FROM guard_operational_history WHERE incident_id=$1',[id]))[0].site_name,'Unknown Site');assert.equal((await q('SELECT next_due_at FROM guard_operational_discovery_jobs WHERE schedule_id=3'))[0].next_due_at,null);assert.equal(await count('SELECT count(*)::int AS n FROM guard_operational_occurrences WHERE schedule_id=3'),0);await pool.query("UPDATE sites SET name='Other tenant post' WHERE id=2");
 });
 assert.ok(RULES.filter(r=>['HEARTBEAT_LOSS','GPS_STALE'].includes(r.code)).every(r=>!r.enabled));await assertSourceCatalog();assert.deepEqual(errors,[]);
 console.log('PRODUCTION_SCHEMA_COMPATIBILITY_EVIDENCE',JSON.stringify({fixtureSha256:crypto.createHash('sha256').update(fixture).digest('hex'),sourceTables:sourceTables.length,allSourceColumns:before.columns.length,allSourceConstraints:before.constraints.length,existingSourceIndexes:before.indexes.length,existingFunctions:before.functions.length,existingTriggers:before.triggers.length,entireSchemaRestored:true,fullMigrationRunner:true,idempotentRunner:true,runtimeAllSourcePaths:true,guardCompanyColumnAbsent:true,originalContractsUnchanged:true,reassignment:true,missingOwnership:true,concurrentAssignment:true,historyPreserved:true,tenantIsolation:true,heartbeatGpsDisabled:true}));
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();for(let attempt=0;attempt<40;attempt++){const n=(await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1',[db])).rows[0].n;if(n===0)break;if(attempt===39)throw Error('ISOLATED_CONNECTION_CLEANUP_DEADLINE');await new Promise(r=>setTimeout(r,50));}await admin.query('DROP DATABASE '+db);await admin.end();}
});
