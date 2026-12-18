const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {Pool}=require('pg');
const {createEmailNotificationService,resolveRecipients,normalizeEmail,renderMessage,isolateIncidentNotifications}=require('../notifications/email-notifications');
const url=process.env.TEST_DATABASE_URL;
const sql=fs.readFileSync(path.join(__dirname,'../database/2026-12-11-tenant-email-notifications.sql'),'utf8');
const fixture=fs.readFileSync(path.join(__dirname,'fixtures/guard-operational-production-schema.sql'),'utf8');
async function isolated(fn){
 assert.ok(['localhost','127.0.0.1','::1'].includes(new URL(url).hostname));
 const admin=new Pool({connectionString:url}),db=`email_${process.pid}_${Date.now()}`;await admin.query('CREATE DATABASE '+db+' TEMPLATE template0');
 const local=new URL(url);local.pathname='/'+db;
 const pool=new Pool({connectionString:local.toString(),max:6,options:'-c timezone=UTC'}),calls=[],logs=[];
 const fetchImpl=async(u,o)=>{calls.push(JSON.parse(o.body));return {ok:true,status:200,json:async()=>({ErrorCode:0,MessageID:'synthetic-'+calls.length})};};
 const service=createEmailNotificationService({pool,env:{POSTMARK_SERVER_TOKEN:'SYNTHETIC-NOT-LIVE'},fetchImpl,logger:{error:(...a)=>logs.push(a)}});
 const q=async(s,a=[])=>(await pool.query(s,a)).rows;
 try{
 await pool.query("DROP SCHEMA public CASCADE");await pool.query(fixture);await pool.query("SET search_path=public,pg_catalog");await pool.query(sql);
 await q(`INSERT INTO companies(id,name,site_prefix,tenant_type) VALUES(1,'Synthetic Demo','DEMO','demo'),(2,'Synthetic Customer','CUST','customer');
 INSERT INTO sites(id,company_id,name,location,site_number,site_code) VALUES(1,1,'Demo Site','Synthetic location',1,'DEMO-001'),(2,2,'Customer Site','Other location',1,'CUST-001');
 INSERT INTO guards(id,full_name,username,site_id) VALUES(1,'Demo Guard','demo-guard',1),(2,'Customer Guard','customer-guard',2);
 INSERT INTO scheduled_shifts(id,site_id,guard_id,scheduled_start,scheduled_end,shift_label) VALUES(1,1,1,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '1 hour',(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '7 hours','Evening'),(2,2,2,(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '1 hour',(NOW() AT TIME ZONE 'Europe/Athens')+INTERVAL '7 hours','Other');
 INSERT INTO guard_sessions(id,guard_id,site_id,login_time,scheduled_shift_start,scheduled_shift_end) SELECT 1,1,1,scheduled_start,scheduled_start,scheduled_end FROM scheduled_shifts WHERE id=1;`);
 const user=async(id,role='supervisor',company=1,extra={})=>q(`INSERT INTO users(id,full_name,username,password_hash,company_id,role,status,access_mode,email,secondary_email) VALUES($1,$2,$2,'SYNTHETIC',$3,$4,$5,$6,$7,$8)`,[id,extra.name||'Synthetic User '+id,company,role,extra.status||'active',extra.mode||'standard',extra.email||`user${id}@example.invalid`,extra.secondary||`second${id}@example.invalid`]);
 await user(1,'company_administrator');await user(2,'operations_manager');await user(3);await user(4,'supervisor',1,{status:'Inactive'});await user(5,'supervisor',1,{mode:'read_only'});await user(6,'system_owner',2);await user(7,'supervisor',2);
 const exception=async({company=1,type='SHIFT_DELAY',action='include_user',uid=6,role=null,expires=null,activates=null}={})=>(await q(`INSERT INTO notification_email_exceptions(company_id,notification_type,action,user_id,role,reason,created_by,expires_at,activates_at) VALUES($1,$2,$3,$4,$5,'Synthetic policy reason',6,$6,COALESCE($7::timestamptz,NOW())) RETURNING id`,[company,type,action,uid,role,expires,activates]))[0].id;
 const event=async(type,id=1,company=1)=>{
 if(type==='SHIFT_DELAY')await q(`INSERT INTO operational_events(id,site_id,scheduled_shift_id,event_type,event_status,severity,title,description,email_status) VALUES($1,$2,$2,'SHIFT_DELAY','open','high','Synthetic','Synthetic','pending')`,[id,company]);
 else if(type==='TEST_ALERT')await q(`INSERT INTO alert_events(id,event_type,mode,company_id,source,status) VALUES($1,'test_alert','test',$2,'Dashboard Settings','submitted')`,[id,company]);
 else await q(`INSERT INTO incidents(id,company_id,site_id,guard_ref,guard_session_id,incident_ref,trigger_time,ai_summary) VALUES($1::bigint,$2::int,$2::bigint,$2::bigint,$3,'INC-SYNTHETIC-'||($1::bigint)::text,NOW(),'Panic alert triggered from web app.')`,[id,company,company===1?1:null]);
 };
 await fn({pool,q,service,calls,logs,user,exception,event,fetchImpl,local});
 }finally{service.stop();await pool.end();await admin.query('DROP DATABASE '+db);await admin.end();}
}
test('email normalization rejects recipient lists and header injection',()=>{
 for(const v of ['','bad','a@example.invalid,b@example.invalid','Name <a@example.invalid>','a@example.invalid\r\nBcc: other@example.invalid','a..b@example.invalid','.a@example.invalid'])assert.equal(normalizeEmail(v),null);
 assert.equal(normalizeEmail('  User@Example.Invalid '),'user@example.invalid');
});
test('real PostgreSQL: tenant email policy, capture, delivery and idempotency',{skip:!url,timeout:120000},async t=>{
 await t.test('Elias synthetic active standard Demo System Owner is a default recipient for all three scopes without exceptions',()=>isolated(async({pool,q,user})=>{
  await user(8,'system_owner',1,{name:'Elias (synthetic)'});
  assert.equal((await q('SELECT count(*)::int AS count FROM notification_email_exceptions'))[0].count,0);
  for(const type of ['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT']){
   const recipients=await resolveRecipients(pool,1,type);
   assert.deepEqual(recipients.map(r=>r.user_id),[1,2,3,8]);
   assert.deepEqual(recipients.filter(r=>r.user_id===8),[{user_id:8,email:'user8@example.invalid',address_kind:'primary'}]);
  }
  assert.equal((await q('SELECT count(*)::int AS count FROM notification_email_exceptions'))[0].count,0);
 }));
 await t.test('inactive Vaggelis and read-only Demo System Owners are excluded even with explicit inclusion',()=>isolated(async({pool,user,exception})=>{
  await user(8,'system_owner',1,{name:'Vaggelis (synthetic)',status:'Inactive'});
  await user(9,'system_owner',1,{mode:'read_only'});
  for(const type of ['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT']){
   for(const uid of [8,9])await exception({uid,type});
   assert.deepEqual((await resolveRecipients(pool,1,type)).map(r=>r.user_id),[1,2,3]);
  }
 }));
 await t.test('Demo default owner uses normalized primary only and requires a valid primary address',()=>isolated(async({pool,q,user})=>{
  await user(8,'system_owner',1,{email:' ELIAS@EXAMPLE.INVALID ',secondary:'secondary-owner@example.invalid'});
  for(const type of ['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT'])assert.deepEqual((await resolveRecipients(pool,1,type)).filter(r=>r.user_id===8),[{user_id:8,email:'elias@example.invalid',address_kind:'primary'}]);
  await q("UPDATE users SET email='invalid' WHERE id=8");
  for(const type of ['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT'])assert.ok(!(await resolveRecipients(pool,1,type)).some(r=>r.user_id===8));
 }));
 await t.test('customer System Owner inclusion requires an active temporary user exception in each scope',()=>isolated(async({pool,q,user,exception})=>{
  await user(8,'system_owner',1);
  for(const type of ['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT']){
   assert.deepEqual((await resolveRecipients(pool,2,type)).map(r=>r.user_id),[7]);
   await assert.rejects(exception({company:2,type,uid:8}),/EXPIRY_REQUIRED/);
   const id=await exception({company:2,type,uid:8,expires:new Date(Date.now()+60000)});
   assert.deepEqual((await resolveRecipients(pool,2,type)).map(r=>r.user_id),[7,8]);
   await q("UPDATE notification_email_exceptions SET revoked_at=NOW(),revoked_by=6,revocation_reason='Diagnostic access ended' WHERE id=$1",[id]);
   await exception({company:2,type,uid:8,activates:new Date(Date.now()-120000),expires:new Date(Date.now()-60000)});
   assert.deepEqual((await resolveRecipients(pool,2,type)).map(r=>r.user_id),[7]);
  }
 }));
 await t.test('Demo defaults follow authoritative membership and tenant type, with exclusions retaining precedence',()=>isolated(async({pool,q,user,exception})=>{
  await user(8,'system_owner',1);
  await exception({uid:8,action:'exclude_user'});
  assert.ok(!(await resolveRecipients(pool,1,'SHIFT_DELAY')).some(r=>r.user_id===8));
  assert.ok((await resolveRecipients(pool,1,'TEST_ALERT')).some(r=>r.user_id===8));
  await q("UPDATE companies SET tenant_type='customer' WHERE id=1");
  assert.ok(!(await resolveRecipients(pool,1,'TEST_ALERT')).some(r=>r.user_id===8));
  await q("UPDATE companies SET tenant_type='demo' WHERE id=1; UPDATE users SET company_id=2 WHERE id=8");
  for(const company of [1,2])assert.ok(!(await resolveRecipients(pool,company,'TEST_ALERT')).some(r=>r.user_id===8));
 }));
 await t.test('all three event types deliver only within their tenant; Demo default has no exception or secondary delivery and retries deduplicate',()=>isolated(async({pool,q,user,event,service,calls})=>{
  await user(8,'system_owner',1,{name:'Elias (synthetic)'});
  await user(9,'system_owner',1,{name:'Vaggelis (synthetic)',status:'Inactive'});
  for(const type of ['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT']){
   await event(type,1,1);await event(type,2,2);
  }
  await service.run();await service.run();
  const rows=await q('SELECT * FROM notification_email_deliveries');
  assert.equal(rows.length,15);assert.equal(calls.length,15);
  assert.equal(rows.filter(r=>r.user_id===8).length,3);
  assert.ok(rows.every(r=>r.address_kind==='primary'&&r.attempt_count===1&&r.status==='sent'));
  assert.ok(rows.every(r=>r.company_id===1?[1,2,3,8].includes(r.user_id):r.company_id===2&&r.user_id===7));
  assert.ok(calls.every(c=>!c.Cc&&!c.Bcc&&!c.To.includes(',')&&!c.To.startsWith('second')));
  assert.ok(calls.filter(c=>c.To==='user8@example.invalid').every(c=>c.TextBody.includes('Synthetic Demo')&&!c.TextBody.includes('Synthetic Customer')));
  assert.ok(calls.filter(c=>c.To==='user7@example.invalid').every(c=>c.TextBody.includes('Synthetic Customer')&&!c.TextBody.includes('Synthetic Demo')));
  assert.ok(!rows.some(r=>r.user_id===9||r.user_id===6));
  assert.equal((await q('SELECT count(*)::int AS count FROM notification_email_exceptions'))[0].count,0);
 }));
 await t.test('three default roles, active/standard only, primary only, no customer owner or foreign users for all event scopes',()=>isolated(async({pool})=>{
  for(const type of ['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT'])assert.deepEqual((await resolveRecipients(pool,1,type)).map(r=>[r.user_id,r.address_kind]),[[1,'primary'],[2,'primary'],[3,'primary']]);
  assert.deepEqual((await resolveRecipients(pool,2,'PANIC_ALERT')).map(r=>r.user_id),[7]);
 }));
 await t.test('specific Demo exception is tenant scoped; customer exception expires; inactive/read-only stay excluded',()=>isolated(async({pool,q,exception})=>{
  const id=await exception();assert.ok((await resolveRecipients(pool,1,'SHIFT_DELAY')).some(r=>r.user_id===6));
  assert.ok(!(await resolveRecipients(pool,2,'SHIFT_DELAY')).some(r=>r.user_id===6));
  await assert.rejects(exception({company:2}),/EXPIRY_REQUIRED/);
  await exception({company:2,expires:new Date(Date.now()+60000)});assert.ok((await resolveRecipients(pool,2,'SHIFT_DELAY')).some(r=>r.user_id===6));
  // Expiration is tested against DB time, not mocked application time.
  await exception({company:2,type:'TEST_ALERT',activates:new Date(Date.now()-120000),expires:new Date(Date.now()-60000)});
  assert.ok(!(await resolveRecipients(pool,2,'TEST_ALERT')).some(r=>r.user_id===6));
  for(const uid of [4,5])await exception({uid});assert.ok(!(await resolveRecipients(pool,1,'SHIFT_DELAY')).some(r=>[4,5].includes(r.user_id)));
  await q("UPDATE notification_email_exceptions SET revoked_at=NOW(),revoked_by=6,revocation_reason='Synthetic revoke' WHERE id=$1",[id]);
  assert.ok(!(await resolveRecipients(pool,1,'SHIFT_DELAY')).some(r=>r.user_id===6));
  await assert.rejects(q('DELETE FROM notification_email_exceptions WHERE id=$1',[id]),/APPEND_ONLY/);
  await assert.rejects(exception({uid:7}),/TENANT_MISMATCH/);
 }));
 await t.test('secondary opt-in and deny precedence, normalized dedup, valid primary required',()=>isolated(async({pool,q,user,exception})=>{
  await exception({action:'secondary_role',uid:null,role:'supervisor'});
  assert.equal((await resolveRecipients(pool,1,'SHIFT_DELAY')).filter(r=>r.address_kind==='secondary').length,1);
  await user(8,'supervisor',1,{email:' USER3@EXAMPLE.INVALID ',secondary:'SECOND3@EXAMPLE.INVALID'});
  assert.equal((await resolveRecipients(pool,1,'SHIFT_DELAY')).filter(r=>r.email==='user3@example.invalid').length,1);
  await user(9,'supervisor',1,{email:'invalid',secondary:'valid@example.invalid'});assert.ok(!(await resolveRecipients(pool,1,'SHIFT_DELAY')).some(r=>r.user_id===9));
  await exception({action:'exclude_role',uid:null,role:'operations_manager'});await exception({uid:2});
  await exception({action:'exclude_user',uid:1});
  assert.deepEqual((await resolveRecipients(pool,1,'SHIFT_DELAY')).map(r=>r.user_id),[3,3]);
 }));
 await t.test('immutable internal policy, actor verification, bounded System Owner exceptions and Demo reclassification',()=>isolated(async({pool,q,exception})=>{
  const id=await exception();await assert.rejects(q("UPDATE notification_email_exceptions SET reason='changed' WHERE id=$1",[id]),/IMMUTABLE/);
  await assert.rejects(q("INSERT INTO notification_email_exceptions(company_id,notification_type,action,user_id,reason,created_by) VALUES(1,'SHIFT_DELAY','include_user',1,'bad actor',1)"),/INTERNAL_ONLY/);
  await assert.rejects(exception({action:'secondary_role',uid:null,role:'system_owner'}),/USER_REQUIRED/);
  await q("UPDATE companies SET tenant_type='customer' WHERE id=1");assert.ok(!(await resolveRecipients(pool,1,'SHIFT_DELAY')).some(r=>r.user_id===6));
 }));
 await t.test('all three source triggers, exact templates, one To per request, no CC/BCC, durable restart and concurrent preparation',()=>isolated(async({pool,q,service,calls,event})=>{
  for(const type of ['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT'])await event(type);
  assert.equal((await q('SELECT * FROM notification_email_sources')).length,3);
  await Promise.all([service.prepareSources(),service.prepareSources()]);assert.equal((await q('SELECT * FROM notification_email_deliveries')).length,9);
  await assert.rejects(q("INSERT INTO notification_email_deliveries(company_id,notification_type,source_id,user_id,destination_email,address_kind) VALUES(1,'PANIC_ALERT',1,1,'user1@example.invalid','primary')"),e=>e.code==='23505');
  const other=createEmailNotificationService({pool,env:{POSTMARK_SERVER_TOKEN:'SYNTHETIC'},fetchImpl:async(u,o)=>{calls.push(JSON.parse(o.body));return {ok:true,status:200,json:async()=>({ErrorCode:0,MessageID:'synthetic-restart'})}}});
  await Promise.all([service.run(),other.run()]);assert.equal(calls.length,9);
  assert.ok(calls.every(c=>normalizeEmail(c.To)===c.To&&!c.Cc&&!c.Bcc));
  const test=calls.find(c=>c.Subject.includes('Alert Test'));assert.ok(test.TextBody.startsWith('TEST ALERT — No operational response required'));
  const panic=calls.find(c=>c.Subject.includes('PANIC ALERT'));for(const s of ['Synthetic Demo','Demo Site','Demo Guard','Current shift:','Priority: high','Incident status: active'])assert.ok(panic.TextBody.includes(s),s);assert.ok(!panic.TextBody.includes('TEST ALERT'));
  const shift=calls.find(c=>c.Subject.includes('Shift Delay'));for(const s of ['Assigned Guard: Demo Guard','Delay Threshold: 15 minutes','Scheduled End:','Operational Event ID: 1'])assert.ok(shift.TextBody.includes(s));
  assert.ok(calls.every(c=>!c.TextBody.includes('Synthetic Customer')&&!c.To.includes('user7')));
  await service.run();assert.equal(calls.length,9);assert.equal((await q("SELECT * FROM notification_email_deliveries WHERE status='sent' AND provider_message_id IS NOT NULL AND attempt_count=1")).length,9);
 }));
 await t.test('database uniqueness, foreign-source suppression and ownership reassignment cannot leak',()=>isolated(async({pool,q,service,calls,event})=>{
  await event('SHIFT_DELAY');await q("UPDATE operational_events SET site_id=2 WHERE id=1");await service.run();assert.equal(calls.length,0);
  await event('PANIC_ALERT');await service.prepareSources();await assert.rejects(q('UPDATE sites SET company_id=2 WHERE id=1'),/company cannot be changed/);await q('UPDATE incidents SET company_id=2 WHERE id=1');await service.run();assert.equal(calls.length,0);
  assert.ok((await q('SELECT * FROM notification_email_deliveries')).every(d=>d.status==='cancelled'));
 }));
 await t.test('explicit rate rejection retries the same rows; ambiguous outcome and interrupted attempt never replay',()=>isolated(async({pool,q,service,event})=>{
  await event('TEST_ALERT');await service.prepareSources();let attempts=0;
  const retry=createEmailNotificationService({pool,env:{POSTMARK_SERVER_TOKEN:'SYNTHETIC'},fetchImpl:async()=>{attempts++;return {ok:false,status:429,json:async()=>({ErrorCode:429})}}});
  await retry.run();assert.equal(attempts,3);await retry.run();assert.equal(attempts,3);
  await q("UPDATE notification_email_deliveries SET next_attempt_at=NOW()");await service.run();
  assert.equal((await q("SELECT * FROM notification_email_deliveries WHERE attempt_count=2 AND status='sent'")).length,3);
  await event('TEST_ALERT',2);await service.prepareSources();let uncertain=0;
  const ambiguous=createEmailNotificationService({pool,env:{POSTMARK_SERVER_TOKEN:'SYNTHETIC'},fetchImpl:async()=>{uncertain++;throw Error('SECRET raw provider data')}});
  await ambiguous.run();await ambiguous.run();assert.equal(uncertain,3);
  await event('TEST_ALERT',3);await service.prepareSources();await q("UPDATE notification_email_deliveries SET status='sending',attempt_count=1,attempted_at=NOW()-INTERVAL '3 minutes' WHERE source_id=3");
  await service.run();assert.equal((await q("SELECT * FROM notification_email_deliveries WHERE source_id=3 AND status='unknown'")).length,3);
  assert.equal((await q('SELECT * FROM notification_email_deliveries')).length,9);
 }));
 await t.test('policy revocation/inactivity after enqueue stops sends, provider quota is not bypassed',()=>isolated(async({pool,q,service,event,exception})=>{
  await exception({type:'PANIC_ALERT'});await event('PANIC_ALERT');await service.prepareSources();
  await q("UPDATE users SET status='Inactive' WHERE id=1;UPDATE notification_email_exceptions SET revoked_at=NOW(),revoked_by=6,revocation_reason='closed'");
  let calls=0;const failing=createEmailNotificationService({pool,env:{POSTMARK_SERVER_TOKEN:'SYNTHETIC'},fetchImpl:async()=>{calls++;return {ok:false,status:422,json:async()=>({ErrorCode:405,Message:'Sensitive quota response'})}}});
  await failing.run();await failing.run();assert.equal(calls,2);assert.equal((await q("SELECT * FROM notification_email_deliveries WHERE status='cancelled'")).length,2);
  assert.ok((await q('SELECT safe_error_code FROM notification_email_deliveries')).every(r=>!String(r.safe_error_code).includes('Sensitive')));
 }));
 await t.test('actual /alert handler returns successful incident despite phone audit failure; email retry never creates another incident',()=>isolated(async({pool,q,service,event})=>{
  const vm=require('node:vm');const server=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
  const route=server.slice(server.indexOf("app.post('/alert'"),server.indexOf('// Vonage delivery webhooks'));
  let handler,kicks=0,questionnaires=0;
  vm.runInNewContext(route,{app:{post:(_path,...handlers)=>handler=handlers.at(-1)},requireGuardAuth:()=>{},pool,
   questionnaireRuntime:{captureColumns:'',captureValues:'',enabled:false,enqueue:()=>questionnaires++},
   INCIDENT_RULES:{defaultPanicPriority:'high',activeToInProgressMinutes:2},reverseGeocode:async()=>null,
   emailNotifications:{kick:()=>kicks++},isolateIncidentNotifications,
   alertDispatcher:{dispatchAlertNotifications:async(args)=>{assert.equal(args.companyId,1);throw Error('SYNTHETIC_NOTIFICATION_FAILURE');}},console:{error:()=>{}}});
  let status=200,response;const res={status(n){status=n;return this;},json(d){response=d;return this;}};
  await handler({body:{company_id:2,source:'SYNTHETIC'},guard:{company_id:1,site_id:1,guard_id:1,session_id:1}},res);
  assert.equal(status,200);assert.equal(response.status,'ok');assert.equal(Number(response.incident.company_id),1);
  assert.equal(response.dispatch.reason,'NOTIFICATION_DELIVERY_FAILED');assert.equal(kicks,1);assert.equal(questionnaires,1);
  assert.equal((await q('SELECT * FROM incidents')).length,1);await service.run();await service.run();assert.equal((await q('SELECT * FROM incidents')).length,1);
  assert.equal((await q('SELECT * FROM notification_email_sources')).length,1);
 }));
 await t.test('actual detector preserves 15-minute threshold and unique open SHIFT_DELAY semantics',()=>isolated(async({pool,q})=>{
  await pool.query(fs.readFileSync(path.join(__dirname,'../database/2026-12-05-guard-operational-intelligence.sql'),'utf8'));
  const vm=require('node:vm');const server=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
  const body=server.slice(server.indexOf('async function detectShiftDelayEvents()'),server.indexOf('function startShiftDelayMonitor()'));
  const ctx={pool,console:{log:()=>{}}};vm.createContext(ctx);vm.runInContext(body,ctx);
  await q("UPDATE scheduled_shifts SET scheduled_start=(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '14 minutes' WHERE id=2");
  assert.equal((await ctx.detectShiftDelayEvents()).length,0);
  await q("UPDATE scheduled_shifts SET scheduled_start=(NOW() AT TIME ZONE 'Europe/Athens')-INTERVAL '16 minutes' WHERE id=2");
  assert.equal((await ctx.detectShiftDelayEvents()).length,1);assert.equal((await ctx.detectShiftDelayEvents()).length,0);
  const rows=await q("SELECT * FROM operational_events WHERE event_type='SHIFT_DELAY' AND event_status='open'");assert.equal(rows.length,1);
  assert.equal(Number((await q('SELECT * FROM notification_email_sources'))[0].company_id),2);
 }));
 for (const failure of ['none','sms','voice','audit']) await t.test(`canonical Test Alert commits before providers; ${failure} failure preserves email, history and IDs`,()=>isolated(async({pool,q,service,calls})=>{
  const {createAlertDispatcher}=require('../notifications/alert-dispatch');
  const {createTestAlertResultReader}=require('../notifications/alert-result-reader');
  const vm=require('node:vm');
  await q(`INSERT INTO alert_recipients(company_id,full_name,phone,sms_enabled,voice_enabled,active)
    VALUES(1,'Synthetic phone','+3010000001',true,true,true),(2,'Other phone','+3020000002',true,true,true)`);
  if(failure==='audit')await q(`CREATE FUNCTION synthetic_phone_audit_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.event_type='SMS_NOTIFICATION_RESULT' THEN RAISE EXCEPTION 'SYNTHETIC_AUDIT_FAILURE'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER synthetic_phone_audit_fault BEFORE INSERT ON alert_events FOR EACH ROW EXECUTE FUNCTION synthetic_phone_audit_fault()`);
  let canonical,phoneCalls=0;const woke=[];
  const dispatcher=createAlertDispatcher({pool,env:{},voiceClient:{voice:{}},onTestReserved:id=>{canonical=id;woke.push(id);}});
  for(const [channel,method] of [['sms','sendSms'],['voice','startVoiceCall']])dispatcher.provider[method]=async phone=>{
    phoneCalls++;assert.equal(phone,'+3010000001');assert.ok(canonical);
    // A separate pool query sees the COMMITTED trigger source before either provider executes.
    assert.equal((await q("SELECT * FROM notification_email_sources WHERE notification_type='TEST_ALERT' AND source_id=$1 AND company_id=1",[canonical])).length,1);
    assert.equal((await q("SELECT * FROM alert_events WHERE event_type='test_alert'",[])).length,1);
    if(failure===channel)throw Error('SYNTHETIC_UNHANDLED_PROVIDER_FAILURE');
    return {phone,status:'submitted',provider:'vonage',...(channel==='sms'?{provider_message_id:'synthetic-sms',provider_status_code:'0'}:{provider_call_uuid:'synthetic-voice'})};
  };
  const server=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
  const route=server.slice(server.indexOf('app.post("/alerts/test"'),server.indexOf('app.get("/settings/test-alerts/'));
  let handler,status=200,body;
  vm.runInNewContext(route,{app:{post:(_path,...handlers)=>handler=handlers.at(-1)},requireAuth:()=>{},alertDispatcher:dispatcher,Date,console:{error:()=>{}}});
  await handler({auth:{effective_company_id:1},body:{company_id:2,test_id:999,source:'UNTRUSTED'}},{status(n){status=n;return this;},json(d){body=d;return this;}});
  assert.equal(status,200);assert.equal(body.status,'ok');assert.equal(body.result.test_id,canonical);assert.equal(body.email.source_event_id,canonical);
  assert.equal(phoneCalls,2);assert.deepEqual(woke,[canonical]);
  assert.equal(body.result.sms.submitted,failure==='sms'?0:1);assert.equal(body.result.voice.submitted,failure==='voice'?0:1);
  assert.ok(body.result.notifications.sms.concat(body.result.notifications.voice).every(r=>r.test_id===canonical));
  if(failure==='audit')assert.equal(body.result.audit_error_code,'TEST_PHONE_AUDIT_FAILED');
  const summaries=await q("SELECT * FROM alert_events WHERE event_type='test_alert'");assert.equal(summaries.length,1);
  assert.equal(summaries[0].event_payload.result.test_id,canonical);assert.deepEqual(summaries[0].event_payload.result,body.result);
  const audits=await q("SELECT event_payload FROM alert_events WHERE event_type IN ('SMS_NOTIFICATION_RESULT','VOICE_CALL_SUBMITTED','VOICE_CALL_FAILED')");
  assert.ok(audits.length>0);assert.ok(audits.every(r=>r.event_payload.test_id===canonical));
  await service.run();assert.equal(calls.length,3);assert.ok(calls.every(c=>c.TextBody.includes('Test event ID: '+canonical)&&!c.To.includes('user7')));
  const deliveries=await service.results(1,'TEST_ALERT',canonical);assert.equal(deliveries.length,3);assert.ok(deliveries.every(d=>d.status==='sent'));
  const reader=createTestAlertResultReader({pool,hydrateTestAlertRows:async rows=>rows.map(r=>({...r.event_payload.result,test_id:r.id}))});
  assert.deepEqual(await reader.getById(1,canonical),body.result);assert.equal(await reader.getById(2,canonical),null);
  const restarted=createAlertDispatcher({pool,env:{},voiceClient:{voice:{}}});
  restarted.provider.sendSms=restarted.provider.startVoiceCall=()=>assert.fail('Must not redispatch phones on canonical replay');
  assert.deepEqual(await restarted.dispatchAlertNotifications({mode:'test',companyId:1,source:'Dashboard Settings',message:'synthetic',test_id:canonical}),body.result);
  await assert.rejects(restarted.dispatchAlertNotifications({mode:'test',companyId:2,source:'Dashboard Settings',message:'synthetic',test_id:canonical}),/TEST_ALERT_NOT_FOUND/);
  await service.run();assert.equal(calls.length,3);assert.equal((await q("SELECT * FROM alert_events WHERE event_type='test_alert'")).length,1);
  assert.equal((await q("SELECT * FROM notification_email_sources WHERE notification_type='TEST_ALERT'")).length,1);
  assert.equal((await q('SELECT * FROM notification_email_deliveries')).length,3);
 }));
 await t.test('email failure leaves phone results unchanged; in-flight canonical replay on restart never repeats providers',()=>isolated(async({pool,q,event,local})=>{
  const {createAlertDispatcher}=require('../notifications/alert-dispatch');
  await q("INSERT INTO alert_recipients(company_id,full_name,phone,sms_enabled,voice_enabled,active) VALUES(1,'Synthetic phone','+3010000001',true,true,true)");
  let id,release,started;const began=new Promise(resolve=>started=resolve),held=new Promise(resolve=>release=resolve);let phoneCalls=0;
  const dispatcher=createAlertDispatcher({pool,env:{},voiceClient:{voice:{}},onTestReserved:value=>id=value});
  dispatcher.provider.sendSms=async phone=>{phoneCalls++;started();await held;return {phone,status:'submitted',provider:'vonage',provider_message_id:'synthetic-sms'};};
  dispatcher.provider.startVoiceCall=async phone=>{phoneCalls++;return {phone,status:'submitted',provider:'vonage',provider_call_uuid:'synthetic-call'};};
  const first=dispatcher.dispatchAlertNotifications({mode:'test',companyId:1,source:'Dashboard Settings',message:'synthetic'});
  await began;assert.ok(id);
  const restart=createAlertDispatcher({pool,env:{},voiceClient:{voice:{}}});
  restart.provider.sendSms=restart.provider.startVoiceCall=()=>assert.fail('No automatic replay of uncertain phone attempts');
  const replay=await restart.dispatchAlertNotifications({mode:'test',companyId:1,source:'Dashboard Settings',message:'synthetic',test_id:id});assert.equal(replay.status,'processing');assert.equal(replay.test_id,id);
  const childScript=`const assert=require('node:assert/strict');const{Pool}=require('pg');const{createAlertDispatcher}=require('./notifications/alert-dispatch');
    const p=new Pool({connectionString:process.env.AEGIS_CANONICAL_TEST_URL});let calls=0;
    const d=createAlertDispatcher({pool:p,env:{},voiceClient:{voice:{}}});d.provider.sendSms=d.provider.startVoiceCall=()=>{calls++;throw Error('MUST_NOT_CALL');};
    (async()=>{try{const id=Number(process.argv[1]);const r=await d.dispatchAlertNotifications({mode:'test',companyId:1,source:'Dashboard Settings',message:'synthetic',test_id:id});
      assert.equal(r.test_id,id);assert.equal(r.status,'processing');assert.equal(calls,0);
      assert.equal((await p.query("SELECT id FROM alert_events WHERE event_type='test_alert'")).rows.length,1);
      assert.equal((await p.query("SELECT source_id FROM notification_email_sources WHERE notification_type='TEST_ALERT'")).rows.length,1);
      console.log(JSON.stringify({freshNodeProcess:true,testId:id,phoneCalls:calls,canonicalRows:1,emailSources:1}));}finally{await p.end();}})().catch(()=>process.exitCode=1);`;
  const child=JSON.parse(require('node:child_process').execFileSync(process.execPath,['-e',childScript,String(id)],{
    cwd:path.join(__dirname,'..'),env:{...process.env,AEGIS_CANONICAL_TEST_URL:local.toString()},encoding:'utf8',timeout:15000}).trim());
  assert.equal(child.freshNodeProcess,true);assert.equal(child.testId,id);console.log('CANONICAL_TEST_RESTART_EVIDENCE',JSON.stringify(child));
  const failingEmail=createEmailNotificationService({pool,env:{},fetchImpl:()=>assert.fail('No live delivery')});
  await failingEmail.run();assert.equal((await q("SELECT * FROM notification_email_deliveries WHERE status='failed'")).length,3);
  release();const result=await first;assert.equal(result.status,'completed');assert.equal(result.sms.submitted,1);assert.equal(result.voice.submitted,1);
  assert.equal(phoneCalls,2);assert.equal(result.test_id,id);assert.equal((await q("SELECT * FROM alert_events WHERE event_type='test_alert'")).length,1);
  assert.equal((await q("SELECT * FROM notification_email_sources WHERE notification_type='TEST_ALERT'")).length,1);
  await failingEmail.run();assert.equal((await q('SELECT * FROM notification_email_deliveries')).length,3);
 }));
 await t.test('generic injected provider handles all event types and persists normalized outcomes without a vendor dependency',()=>isolated(async({pool,q,event})=>{
  for(const type of ['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT'])await event(type);
  const sent=[];const synthetic={async send(input){sent.push(input);return {status:'sent',provider:'synthetic',messageId:'synthetic-'+sent.length,safeErrorCode:null};}};
  const generic=createEmailNotificationService({pool,env:{EMAIL_PROVIDER:'not-used',POSTMARK_SERVER_TOKEN:'NOT_USED'},provider:synthetic,fetchImpl:()=>assert.fail('Shared service must not request vendor')});
  await generic.run();assert.equal(sent.length,9);
  assert.ok(sent.every(m=>Object.keys(m).sort().join(',')==='metadata,subject,text,timeoutMs,to'));
  assert.ok(sent.every(m=>m.timeoutMs===10000&&normalizeEmail(m.to)===m.to&&m.metadata.aegis_delivery_id));
  assert.equal((await q("SELECT * FROM notification_email_deliveries WHERE status='sent' AND provider_message_id LIKE 'synthetic-%'")).length,9);
  await generic.run();assert.equal(sent.length,9);assert.equal((await q('SELECT * FROM notification_email_deliveries')).length,9);
 }));
 await t.test('unknown provider configuration is a terminal sanitized ledger error without fallback',()=>isolated(async({pool,q,event})=>{
  await event('TEST_ALERT');let network=0;
  const unknown=createEmailNotificationService({pool,env:{EMAIL_PROVIDER:'SECRET_UNSUPPORTED',POSTMARK_SERVER_TOKEN:'SYNTHETIC'},fetchImpl:()=>{network++;assert.fail('No fallback');}});
  await unknown.run();await unknown.run();assert.equal(network,0);
  const rows=await q('SELECT * FROM notification_email_deliveries');assert.equal(rows.length,3);
  assert.ok(rows.every(r=>r.status==='failed'&&r.safe_error_code==='EMAIL_PROVIDER_UNSUPPORTED'&&r.attempt_count===1));
  assert.ok(!JSON.stringify(rows).includes('SECRET_UNSUPPORTED'));
 }));
 await t.test('injected provider retry and ambiguous outcomes use the unchanged generic ledger policy',()=>isolated(async({pool,q,event})=>{
  await event('TEST_ALERT');let calls=0;
  const retry=createEmailNotificationService({pool,provider:{async send(){calls++;return Object.freeze({status:'retry',provider:'synthetic',messageId:null,safeErrorCode:'EMAIL_SYNTHETIC_REJECTED'});}}});
  await retry.run();await retry.run();assert.equal(calls,3);
  for(let n=0;n<4;n++){await q("UPDATE notification_email_deliveries SET next_attempt_at=NOW() WHERE status='retry'");await retry.run();}
  assert.equal(calls,15);assert.ok((await q('SELECT * FROM notification_email_deliveries')).every(r=>r.status==='failed'&&r.attempt_count===5&&r.safe_error_code==='EMAIL_RETRY_LIMIT'));
  await event('TEST_ALERT',2);let uncertain=0;
  const throwing=createEmailNotificationService({pool,provider:{async send(){uncertain++;throw Error('SECRET_PROVIDER_ERROR');}}});
  await throwing.run();await throwing.run();assert.equal(uncertain,3);
  assert.ok((await q('SELECT * FROM notification_email_deliveries WHERE source_id=2')).every(r=>r.status==='unknown'&&r.safe_error_code==='EMAIL_TRANSPORT_OUTCOME_UNKNOWN'));
  await event('TEST_ALERT',3);
  const invalid=createEmailNotificationService({pool,provider:{async send(){return {status:'success',provider:'synthetic',messageId:null,safeErrorCode:'SECRET raw response'};}}});
  await invalid.run();assert.ok((await q('SELECT * FROM notification_email_deliveries WHERE source_id=3')).every(r=>r.status==='unknown'&&r.safe_error_code==='EMAIL_PROVIDER_RESULT_INVALID'));
 }));
 await t.test('Postmark failure cannot undo the persisted incident or affect successful SMS/Voice response',()=>isolated(async({pool,q,service,event})=>{
  await event('PANIC_ALERT');const before=await q('SELECT * FROM incidents');
  const dispatch={status:'submitted',notifications:{sms:[{phone:'SYNTHETIC',status:'submitted'}],voice:[{phone:'SYNTHETIC',status:'submitted'}]}};
  assert.equal(await isolateIncidentNotifications(async()=>dispatch),dispatch);
  assert.equal((await isolateIncidentNotifications(async()=>{throw Error('audit write failed')})).reason,'NOTIFICATION_DELIVERY_FAILED');
  const failing=createEmailNotificationService({pool,env:{},fetchImpl:()=>{throw Error('MUST NOT CALL')}});await failing.run();
  assert.deepEqual(await q('SELECT * FROM incidents'),before);assert.equal((await q("SELECT * FROM notification_email_deliveries WHERE status='failed' AND safe_error_code='EMAIL_NOT_CONFIGURED'")).length,3);
 }));
});
test('unchanged fifteen-minute threshold and trusted route context with isolated email kick',()=>{
 const s=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
 assert.match(s,/ss\.scheduled_start \+ INTERVAL '15 minutes'/);
 const panic=s.slice(s.indexOf("app.post('/alert'"),s.indexOf('// Vonage delivery webhooks'));
 assert.match(panic,/requireGuardAuth/);assert.match(panic,/company_id: companyId/);assert.match(panic,/s\.company_id/);assert.match(panic,/emailNotifications\.kick\(\)/);assert.match(panic,/isolateIncidentNotifications/);assert.ok(panic.indexOf('emailNotifications.kick()')<panic.indexOf('await isolateIncidentNotifications'));
 const testRoute=s.slice(s.indexOf('app.post("/alerts/test"'),s.indexOf('app.get("/settings/test-alerts/'));
 assert.match(testRoute,/companyId: req\.auth\.effective_company_id/);assert.doesNotMatch(testRoute,/req\.body/);
 assert.doesNotMatch(fs.readFileSync(path.join(__dirname,'../notifications/email-notifications.js'),'utf8'),/alert_recipients/);
});
