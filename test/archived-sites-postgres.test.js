const shiftClock=require("../operations/guard-shift-clock");
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {Pool}=require('pg');
const {readOpenIncidentCounts}=require('../incident-attention-counts');
const {PATROL_SITES_SQL}=require('../patrol/dashboard-occurrences');
const {attachCorrectionsToRows}=require('../patrol/corrections');
const {createGuardOperationalService}=require('../operations/guard-operational');
const {enforceOperationalSiteAccess,operationalExclusions}=require('../operations/site-lifecycle-policy');
const root=path.join(__dirname,'..'),url=process.env.TEST_DATABASE_URL;
const source=fs.readFileSync(path.join(root,'server.js'),'utf8').replace(/\r\n/g,'\n');
function route(pathname){const starts=[...source.matchAll(/\napp\.(get|post|put|delete)\(/g)];const m=starts.find(m=>new RegExp('^\\napp\\.\\w+\\(\\s*["\']'+pathname.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'["\']').test(source.slice(m.index)));assert.ok(m,pathname);const next=starts.find(n=>n.index>m.index);return source.slice(m.index,next?.index||source.length);}
function handler(pathname,pool,extra={}){let fn;vm.runInNewContext(route(pathname),{app:{get:(_p,...f)=>fn=f.at(-1),post:(_p,...f)=>fn=f.at(-1)},requireAuth:()=>{},pool,console,process:{env:{}},getCompanyTimezone:async()=>'Europe/Athens',formatReportTime:value=>value,readOpenIncidentCounts,operationalExclusions,guardOperationalService:{current:async()=>({status:'ready',guards:[]})},ensureAlertEventsTable:async()=>{},INCIDENT_RESOLVED_RECENT_HOURS:2,patrolScanLocation:{enabled:false},PATROL_SITES_SQL,attachCorrectionsToRows,...shiftClock,...extra});return fn;}
const response=()=>({statusCode:200,status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}});
test('archived sites: production-schema lifecycle, live readers, write races and immutable history',{skip:!url,timeout:120000},async t=>{
 assert.ok(['127.0.0.1','localhost'].includes(new URL(url).hostname));const admin=new Pool({connectionString:url}),name='archive_'+process.pid+'_'+Date.now();await admin.query('CREATE DATABASE '+name+' TEMPLATE template0');const u=new URL(url);u.pathname='/'+name;const pool=new Pool({connectionString:u.toString(),max:8}),q=async(s,a=[])=>(await pool.query(s,a)).rows;
 try{
 await pool.query('DROP SCHEMA public CASCADE');
 await pool.query(fs.readFileSync(path.join(root,'test/fixtures/guard-operational-production-schema.sql'),'utf8'));
 await pool.query('SET search_path=public,pg_catalog');
 await pool.query(fs.readFileSync(path.join(root,'database/2026-12-05-guard-operational-intelligence.sql'),'utf8'));
  await pool.query(fs.readFileSync(path.join(root,'database/2026-12-16-guards-operations-review.sql'),'utf8'));
 await q(`INSERT INTO companies(id,name,site_prefix) VALUES(1,'Synthetic Alpha','AAA'),(2,'Synthetic Foreign','BBB');
 INSERT INTO sites(id,company_id,name,location,status,site_number,site_code) VALUES(1,1,'Active Synthetic','Synthetic city','active',1,'AAA-001'),(2,1,'Inactive Synthetic','Synthetic city','inactive',2,'AAA-002'),(3,1,'Archived Synthetic','Synthetic city','active',3,'AAA-003'),(4,2,'Foreign Synthetic','Other city','active',1,'BBB-001');
 INSERT INTO guards(id,full_name,username,site_id,password_hash) SELECT id,'Synthetic guard '||id,'synthetic.guard.'||id,id,'$2SYNTHETIC' FROM sites;
 INSERT INTO users(id,full_name,username,password_hash,company_id) VALUES(1,'Synthetic Admin','synthetic.admin','SYNTHETIC',1);`);
 await q(`INSERT INTO guard_sessions(id,guard_id,site_id,login_time,last_heartbeat,scheduled_shift_start,scheduled_shift_end) SELECT id,id,id,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '1 hour',NOW(),(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '2 hours',(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '3 hours' FROM sites;
 INSERT INTO incidents(id,company_id,site_id,guard_ref,guard_session_id,incident_ref,trigger_time,ai_summary,status) SELECT id,company_id,id,id,id,'SYN-'||id,NOW(),'Panic alert triggered from web app.','active' FROM sites;
 INSERT INTO incidents(id,company_id,site_id,guard_ref,incident_ref,trigger_time,status) VALUES(10,1,1,1,'SYN-SECOND',NOW(),'in_progress'),(11,1,3,3,'SYN-ARCHIVE-RESOLVED',NOW()-INTERVAL '1 day','resolved');
 INSERT INTO patrol_points(id,site_id,point_name,active,qr_token) SELECT id,id,'Synthetic point '||id,true,gen_random_uuid() FROM sites;
 INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,active,scheduled_date,scheduled_time) SELECT id,id,id,'manual',true,CURRENT_DATE,'00:00' FROM sites;
 INSERT INTO patrol_logs(id,site_id,guard_id,point_id,patrol_time,completion_status) SELECT id,id,id,id,NOW()-INTERVAL '1 hour','completed' FROM sites;`);
 const service=createGuardOperationalService({pool,logger:{error:()=>{}}});assert.ok(await service.reconcile());
 const before=(await q('SELECT row_to_json(i) row FROM incidents i WHERE site_id=3 ORDER BY id')).map(x=>x.row);
 await q("UPDATE sites SET status='archived' WHERE id=3");
 await pool.query(fs.readFileSync(path.join(root,'database/2026-12-11-archived-site-operational-boundary.sql'),'utf8'));
 await t.test('live cards, all incidents, timeline and aggregates exclude archived, preserve inactive and tenant isolation',async()=>{
  const req={auth:{effective_company_id:1},query:{}};
  for(const endpoint of ['/incidents/site-monitoring','/incidents/live','/dashboard/incident-timeline','/guards/active','/guards/live-locations','/sites','/dashboard/metrics']){
   const res=response();await handler(endpoint,pool)(req,res);assert.equal(res.statusCode,200,endpoint+JSON.stringify(res.body));
   const text=JSON.stringify(res.body);assert.ok(!text.includes('Archived Synthetic'),endpoint);assert.ok(!text.includes('Foreign Synthetic'),endpoint);
   if(endpoint==='/incidents/site-monitoring'){assert.deepEqual(Array.from(res.body.cards,c=>Number(c.siteId)),[1,2]);assert.equal(res.body.open_incident_counts.active,2);assert.equal(res.body.open_incident_counts.in_progress,1);}
   if(endpoint==='/guards/active'){assert.deepEqual(res.body.guards.map(r=>r.site_id),[1,2]);assert.deepEqual(res.body.operational_exclusions.site_ids,[3]);}
  }
  await q("INSERT INTO push_subscriptions(guard_id,session_id,site_id,endpoint,p256dh,auth,active) VALUES(1,1,1,'https://push.example.invalid/archive-test','SYNTHETIC','SYNTHETIC',true)");
  await q('UPDATE guards SET site_id=3 WHERE id=1');
  for(const endpoint of ['/sites','/guards/active','/guards/live-locations','/incidents/site-monitoring','/dashboard/metrics']){
   const res=response();await handler(endpoint,pool)(req,res);assert.equal(res.statusCode,200,endpoint+JSON.stringify(res.body));
   assert.ok(!JSON.stringify(res.body).includes('Synthetic guard 1'),endpoint+' must not revive a guard reassigned to an archived site');
   if(endpoint==='/sites')assert.equal(res.body.sites.find(s=>s.id===1).on_duty,0);
   if(endpoint==='/dashboard/metrics')assert.equal(res.body.guardsOnDuty,0);
  }
  const pushStart=source.indexOf('async function sendPushNotificationToGuard'),pushEnd=source.indexOf('async function sendPatrolReminderPushIfNeeded',pushStart);let providerCalls=0;
  const ctx={pool,console,...shiftClock,webpush:{sendNotification:async()=>{providerCalls++;}},systemStatusService:{recordTenantPush:async()=>{}}};vm.runInNewContext(source.slice(pushStart,pushEnd)+'\nthis.send=sendPushNotificationToGuard',ctx);
  assert.equal((await ctx.send({guardId:1,sessionId:1,siteId:1,payload:{title:'Synthetic only'}})).status,'no_subscriptions');assert.equal(providerCalls,0);
  await q('UPDATE guards SET site_id=1 WHERE id=1');
  assert.deepEqual(await readOpenIncidentCounts(pool,1),{active:2,in_progress:1});
  assert.deepEqual(await readOpenIncidentCounts(pool,2),{active:1,in_progress:0});
 });
 await t.test('Sites Overview reads saved schedule state independently of required shifts and duty counts',async()=>{
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   await client.query(`
     INSERT INTO sites(id,company_id,name,location,status,site_number,site_code,required_shifts,shift_rules) VALUES
       (5,1,'Asteras','Synthetic','active',5,'AAA-005',5,'{"shifts":[{"start":"","end":""}]}'),
       (6,1,'Maritime','Synthetic','active',6,'AAA-006',2,NULL),
       (7,1,'Later Shift','Synthetic','active',7,'AAA-007',1,'{"shifts":[{"start":"16:00","end":"18:00"}]}'),
       (8,1,'Current Shift','Synthetic','active',8,'AAA-008',1,'{"shifts":[{"start":"22:00","end":"06:00"}]}');
     INSERT INTO guards(id,full_name,username,site_id,password_hash,active)
       VALUES(5,'Synthetic assigned guard','synthetic.asteras',5,'SYNTHETIC',true);
     INSERT INTO scheduled_shifts(site_id,scheduled_start,scheduled_end,shift_label)
       SELECT site_id,(NOW() AT TIME ZONE 'Europe/Athens') + minutes * INTERVAL '1 minute',
         (NOW() AT TIME ZONE 'Europe/Athens') + (minutes + 120) * INTERVAL '1 minute','Synthetic'
       FROM (VALUES (7,60),(8,-60)) AS planned(site_id,minutes);
   `);
   const request={auth:{effective_company_id:1},query:{include_shift_schedule:'overview'}};
   const overview=response();
   await handler('/sites',client)(request,overview);
   assert.equal(overview.statusCode,200,JSON.stringify(overview.body));
   const states=overview.body.sites.slice(2).map(row=>[row.id,row.shift_schedule_status,row.on_duty,row.guards_assigned]);
   assert.deepEqual(states,[[5,'unconfigured',0,1],[6,'unconfigured',0,0],[7,'outside',0,0],[8,'current',0,0]]);
   const failed=response(), ordinary=response();
   const scheduleFailure={query:(sql,args)=>sql.includes('AS shift_schedule_status')
    ? Promise.reject(new Error('Synthetic schedule read failure')) : client.query(sql,args)};
   await handler('/sites',scheduleFailure,{console:{error(){}}})(request,failed);
   await handler('/sites',client)({auth:request.auth},ordinary);
   assert.equal(failed.statusCode,200);
   assert.deepEqual(failed.body.sites,ordinary.body.sites);
   assert.equal(failed.body.sites.find(row=>row.id===5).guards_assigned,1);
   assert.ok(failed.body.sites.every(row=>!Object.hasOwn(row,'shift_schedule_status')));
  }finally{await client.query('ROLLBACK');client.release();}
 });
 await t.test('dashboard metrics keep the existing date, status, tenant and latest-resolution rules',async()=>{
  const client=await pool.connect();
  try{
  await client.query('BEGIN');
  await client.query(`INSERT INTO incidents(id,company_id,site_id,guard_ref,incident_ref,created_at,trigger_time,resolved_time,status) VALUES
    (71,1,1,1,'SYN-OLDER',CURRENT_DATE-1, NOW()-INTERVAL '3 hours', NOW()-INTERVAL '2 hours','resolved'),
    (72,1,2,2,'SYN-LATEST',CURRENT_DATE-1,NOW()-INTERVAL '1 hour 2 minutes 8 seconds',NOW()-INTERVAL '1 second','resolved'),
    (73,2,4,4,'SYN-FOREIGN-LATEST',CURRENT_DATE-1,NOW(),NOW(),'resolved'),
    (74,1,1,1,'SYN-NO-TRIGGER',CURRENT_DATE-1,NULL,NOW(),'resolved')`);
  await client.query("UPDATE incidents SET resolved_time=NOW() WHERE id=11");
  const read=handler('/dashboard/metrics',client),alpha=response(),foreign=response(),empty=response();
  await read({auth:{effective_company_id:1}},alpha);
  await read({auth:{effective_company_id:2}},foreign);
  await read({auth:{effective_company_id:999}},empty);
  assert.equal(alpha.body.activeIncidents,3);
  assert.equal(alpha.body.alertsToday,3);
  assert.equal(alpha.body.guardsOnDuty,1);
  assert.equal(alpha.body.responseTime,'1h 2m 7s');
  assert.equal(alpha.body.metricStatus.responseTime,'available');
  assert.equal(foreign.body.activeIncidents,1);
  assert.equal(foreign.body.responseTime,'0s');
  assert.equal(foreign.body.metricStatus.responseTime,'available');
  assert.equal(empty.body.activeIncidents,0);
  assert.equal(empty.body.metricStatus.activeIncidents,'available');
  assert.equal(empty.body.metricStatus.responseTime,'no_data');
  assert.equal(empty.body.responseTime,null);
  }finally{await client.query('ROLLBACK');client.release();}
 });
 await t.test('patrol lists/queues exclude archived; historical site navigation remains tenant scoped',async()=>{
  const res=response();await handler('/patrols/sites',pool)({auth:{effective_company_id:1}},res);assert.equal(res.statusCode,200,JSON.stringify(res.body));
  assert.equal(res.body.scan_location_enabled,false);
  assert.deepEqual(res.body.sites.map(s=>s.site_id),[1,2]);assert.deepEqual(res.body.archived_history_sites.map(s=>s.site_id),[3]);
  for(const endpoint of ['/patrols/sites/3/details','/settings/sites/3/patrol-schedules/manual','/settings/sites/3/patrol-points','/admin/scheduled-shifts/generate','/settings/guards']){
   const res=response(),req={method:endpoint.endsWith('details')?'GET':'POST',path:endpoint,auth:{effective_company_id:1},body:{site_id:3}};
   assert.equal(await enforceOperationalSiteAccess(req,res,pool),true);assert.equal(res.body.code,'SITE_ARCHIVED');
   const other=response();await enforceOperationalSiteAccess({...req,auth:{effective_company_id:2}},other,pool);assert.equal(other.statusCode,404);assert.equal(other.body.code,'SITE_NOT_FOUND');
  }
  for(const site of [1,2])assert.equal(await enforceOperationalSiteAccess({method:'POST',path:'/settings/sites/'+site+'/patrol-points',auth:{effective_company_id:1}},response(),pool),false);
  for(const endpoint of ['/incidents/resolved','/patrols/missed-history','/patrols/completed-history','/guards/shifts/history','/settings/sites/3/restore'])assert.equal(await enforceOperationalSiteAccess({method:'GET',path:endpoint,auth:{effective_company_id:1}},response(),pool),false);
 });
 await t.test('Last Patrol selects the scan ID, timestamp, checkpoint and GPS from the same row',async()=>{
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   await client.query(`INSERT INTO patrol_points(id,site_id,point_name,active) VALUES(81,1,'Synthetic selected checkpoint',true);
    INSERT INTO patrol_logs(id,site_id,guard_id,point_id,patrol_time,latitude,longitude) VALUES
      (81,1,1,1,'2030-01-02T03:04:05',38,24),
      (82,1,1,81,'2030-01-02T03:04:05',0,23.5),
      (83,1,1,1,NULL,39,25)`);
   const res=response();
   await handler('/patrols/sites',client)({auth:{effective_company_id:1}},res);
   assert.equal(res.statusCode,200,JSON.stringify(res.body));
   const site=res.body.sites.find(row=>row.site_id===1);
   assert.equal(site.last_patrol_id,82);
   assert.equal(site.last_patrol_point,'Synthetic selected checkpoint');
   assert.equal(site.last_patrol_latitude,'0');
   assert.equal(site.last_patrol_longitude,'23.5');
   const {rows:[selected]}=await client.query('SELECT patrol_time FROM patrol_logs WHERE id=$1',[site.last_patrol_id]);
   assert.equal(site.last_patrol.valueOf(),selected.patrol_time.valueOf());
  }finally{await client.query('ROLLBACK');client.release();}
 });
 await t.test('actual guard login and existing authenticated session reject archived sites before operational effects',async()=>{
  const {archivedSiteResponse}=require('../operations/site-lifecycle-policy');
  const login=handler('/guard/login',pool,{crypto:require('node:crypto'),bcrypt:{compare:async()=>true},authProtection:{getThrottle:async()=>null,recordSuccess:async()=>{}},archivedSiteResponse,INVALID_ACCOUNT_PASSWORD_HASH:'SYNTHETIC',rejectInvalidCredentials:()=>assert.fail('Synthetic valid password must reach site gate')});
  const res=response();await login({body:{username:'synthetic.guard.3',password:'SYNTHETIC',site_id:1,company_id:2}},res);assert.equal(res.statusCode,403);assert.equal(res.body.code,'SITE_ARCHIVED');
  const inactive=response();await login({body:{username:'synthetic.guard.2',password:'SYNTHETIC'}},inactive);assert.equal(inactive.body.code,'SITE_INACTIVE');
  await q("UPDATE guard_sessions SET session_token='synthetic-archive-session' WHERE id=3");
  const start=source.indexOf('async function requireGuardAuth('),end=source.indexOf('// AUTH CONTEXT TEST',start),ctx={pool,console,archivedSiteResponse,...shiftClock};
  vm.runInNewContext(source.slice(start,end)+'\nthis.authenticate=requireGuardAuth',ctx);const denied=response();let continued=false;await ctx.authenticate({headers:{authorization:'Bearer synthetic-archive-session'},path:'/alert'},denied,()=>continued=true);assert.equal(denied.body.code,'SITE_ARCHIVED');assert.equal(continued,false);
 });
 await t.test('database write guard rejects new archived sessions, alerts, reports, patrols and schedules without touching history',async()=>{
  const inserts=["INSERT INTO guard_sessions(guard_id,site_id) VALUES(3,3)","INSERT INTO incidents(site_id,company_id,guard_ref) VALUES(3,1,3)","INSERT INTO scheduled_shifts(site_id,scheduled_start,scheduled_end) VALUES(3,NOW(),NOW()+INTERVAL '1 hour')","INSERT INTO patrol_points(site_id,point_name) VALUES(3,'blocked')","INSERT INTO patrol_schedules(site_id,schedule_type) VALUES(3,'manual')","INSERT INTO patrol_logs(site_id,guard_id,point_id) VALUES(3,3,3)","INSERT INTO guard_shift_reports(company_id,site_id,guard_id,session_id,report_number,category,priority,message) VALUES(1,3,3,3,'SYN-ARCH','OTHER','LOW','Synthetic')"];
  for(const sql of inserts)await assert.rejects(q(sql),e=>e.message==='SITE_ARCHIVED',sql);
  assert.deepEqual((await q('SELECT row_to_json(i) row FROM incidents i WHERE site_id=3 ORDER BY id')).map(x=>x.row),before);
  assert.equal((await q('SELECT count(*)::int n FROM patrol_logs WHERE site_id=3'))[0].n,1);
  const history=response();await handler('/sites',pool)({auth:{effective_company_id:1},query:{include_archived:'history'}},history);assert.deepEqual(history.body.sites.map(s=>s.id),[1,2,3]);
  const resolved=response();await handler('/incidents/resolved',pool)({auth:{effective_company_id:1},query:{}},resolved);assert.equal(resolved.statusCode,200);assert.ok(JSON.stringify(resolved.body).includes('Archived Synthetic'));
 });
 await t.test('archived guard assessments disappear immediately; polling does not write or erase ledger history',async()=>{
  const count=async()=>Number((await q('SELECT count(*) n FROM guard_operational_history'))[0].n),n=await count();
  const current=await service.current(1);assert.notEqual(current.status,'unavailable');assert.ok(current.guards.every(g=>g.site_id!==3));await service.current(1);assert.equal(await count(),n);
 });
 await t.test('archive/insert concurrency serializes and cannot race a new session into an archived site',async()=>{
  const a=await pool.connect(),b=await pool.connect();try{await a.query('BEGIN');await a.query("UPDATE sites SET status='archived' WHERE id=1");
   let settled=false;const pending=b.query('INSERT INTO guard_sessions(guard_id,site_id) VALUES(1,1)').then(()=>{settled=true;throw Error('must reject')},e=>{settled=true;return e;});
   await new Promise(r=>setTimeout(r,50));assert.equal(settled,false);await a.query('COMMIT');assert.equal((await pending).message,'SITE_ARCHIVED');
  }finally{await a.query('ROLLBACK');a.release();b.release();}await q("UPDATE sites SET status='active' WHERE id=1");
 });
 await t.test('restore returns inactive without operational activation; explicit activation is separate',async()=>{
  const fnSource=source.slice(source.indexOf('async function handleSiteLifecycle'),source.indexOf('app.put(',source.indexOf('async function handleSiteLifecycle')));const ctx={pool,console};vm.runInNewContext(fnSource+'\nthis.restore=handleSiteLifecycle',ctx);const restored=response();await ctx.restore({params:{id:3},auth:{effective_company_id:1,user_id:1}},restored,'restore');assert.equal(restored.statusCode,200);
  assert.equal((await q('SELECT status FROM sites WHERE id=3'))[0].status,'inactive');assert.equal(await enforceOperationalSiteAccess({method:'GET',path:'/patrols/sites/3/details',auth:{effective_company_id:1}},response(),pool),false);
  const res=response();await handler('/sites',pool)({auth:{effective_company_id:1},query:{}},res);assert.ok(res.body.sites.some(s=>s.id===3&&s.status==='inactive'));
  const duty=response();await handler('/guards/active',pool)({auth:{effective_company_id:1},query:{}},duty);assert.ok(duty.body.guards.some(g=>g.site_id===3&&!g.guard_id),'Restored inactive card must not revive the old session');
  const locations=response();await handler('/guards/live-locations',pool)({auth:{effective_company_id:1},query:{}},locations);assert.ok(!JSON.stringify(locations.body).includes('Synthetic guard 3'));
  const status=await service.current(1);assert.ok(status.guards.filter(g=>g.site_id===3).every(g=>!g.on_duty&&g.duty_sessions.length===0));
  assert.deepEqual((await q('SELECT row_to_json(i) row FROM incidents i WHERE site_id=3 ORDER BY id')).map(x=>x.row),before);
  await q("UPDATE sites SET status='active' WHERE id=3");assert.equal((await q('SELECT status FROM sites WHERE id=3'))[0].status,'active');
 });
 }finally{await pool.end();await admin.query('DROP DATABASE '+name);await admin.end();}
});
