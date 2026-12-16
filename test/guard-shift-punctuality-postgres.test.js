const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {Pool}=require('pg');const express=require('express');const {registerGuardOperationalRoutes}=require('../operations/guard-operational-routes');
const {createGuardOperationalService}=require('../operations/guard-operational');
const {SESSION_SNAPSHOT_JOIN,SESSION_SNAPSHOT_FIELDS,shiftPunctuality}=require('../operations/guard-shift-punctuality');
const url=process.env.TEST_DATABASE_URL;
test('production-schema shift snapshot, punctuality, historical integrity and isolation',{skip:!url,timeout:60000},async t=>{
 assert.ok(['127.0.0.1','localhost','::1'].includes(new URL(url).hostname));
 const admin=new Pool({connectionString:url}),db='punctuality_'+process.pid;await admin.query('CREATE DATABASE '+db+' TEMPLATE template0');const local=new URL(url);local.pathname='/'+db;
 const pool=new Pool({connectionString:local.toString(),options:'-c timezone=UTC'}),errors=[];
 let server;let auth={user_id:1,effective_company_id:1,permissions:['guards.view','exports.view']};let exported;const app=express();
 const svc=createGuardOperationalService({pool,logger:{error:(...a)=>errors.push(a)}});
 try{
 await pool.query('DROP SCHEMA public CASCADE');await pool.query(fs.readFileSync(path.join(__dirname,'fixtures/guard-operational-production-schema.sql'),'utf8'));
 await pool.query('SET search_path=public,pg_catalog;SET check_function_bodies=on');await pool.query(fs.readFileSync(path.join(__dirname,'../database/2026-12-05-guard-operational-intelligence.sql'),'utf8'));
  await pool.query('SET search_path=public,pg_catalog;SET check_function_bodies=on');await pool.query(fs.readFileSync(path.join(__dirname,'../database/2026-12-16-guards-operations-review.sql'),'utf8'));
 await pool.query(`INSERT INTO companies(id,name,site_prefix,timezone) VALUES(1,'Synthetic','SYN','Europe/Athens'),(2,'Other','OTH','Europe/Athens');
 INSERT INTO sites(id,company_id,name,site_number,site_code) VALUES(1,1,'North',1,'SYN-001'),(2,2,'Other',1,'OTH-001');
 INSERT INTO guards(id,site_id,full_name,username) VALUES(1,1,'Synthetic','punctual'),(2,2,'Other','other');`);
 async function session(id,start,actual,end='2027-01-16 07:00',site=1,guard=1){
 await pool.query(`WITH basis AS(SELECT set_config('aegis.guard_login_basis','Europe/Athens@'||md5(current_query()),true))
 INSERT INTO guard_sessions(id,guard_id,site_id,login_time,scheduled_shift_start,scheduled_shift_end)
 SELECT $1,$2,$3,$4::timestamp,$5::timestamp,$6::timestamp FROM basis`,[id,guard,site,actual,start,end]);
 await svc.reconcile();assert.deepEqual(errors,[]);
 }
 async function read(id){const r=await pool.query(`SELECT h.*,${SESSION_SNAPSHOT_FIELDS} FROM guard_operational_history h ${SESSION_SNAPSHOT_JOIN} WHERE h.company_id=1 AND h.source_type='session' AND h.session_id=$1 ORDER BY h.id DESC LIMIT 1`,[id]);return shiftPunctuality(r.rows[0]);}
 await t.test('47m10s late start uses original snapshot, does not create Attention',async()=>{
 await session(1,'2027-01-15 19:00','2027-01-15 19:47:10');const s=await read(1);assert.equal(s.deviation_seconds,2830);assert.equal(s.punctuality,'late');assert.equal(s.scheduled_start,'2027-01-15T17:00:00.000Z');assert.equal(s.actual_start,'2027-01-15T17:47:10.000Z');assert.equal((await pool.query("SELECT count(*)::int AS n FROM guard_operational_history WHERE severity<>'normal'")).rows[0].n,0);
 const current=await svc.current(1);assert.equal(current.guards[0].duty_sessions[0].deviation_seconds,2830);assert.equal(current.guards[0].severity,'normal');assert.equal((await svc.current(2)).guards.length,0);
 });
 await t.test('later source-window or site-rule changes cannot overwrite original schedule',async()=>{
 await pool.query("UPDATE guard_sessions SET scheduled_shift_start='2027-01-15 20:00' WHERE id=1");await pool.query(`UPDATE sites SET shift_rules='{"shifts":[{"start":"21:00","end":"07:00"}]}' WHERE id=1`);assert.equal((await read(1)).scheduled_start,'2027-01-15T17:00:00.000Z');
 });
 await t.test('early, on time and existing tolerance boundary',async()=>{
 for(const [id,actual,expected,delta] of [[2,'18:55','early',-300],[3,'19:00','on_time',0],[4,'19:15','within_tolerance',900],[5,'19:15:01','late',901],[9,'19:15:00.000001','late',900.000001]]){await session(id,'2027-01-15 19:00','2027-01-15 '+actual);const s=await read(id);assert.equal(s.punctuality,expected);assert.equal(s.deviation_seconds,delta);}
 });
 await t.test('overnight and summer timestamps respect Athens instant semantics',async()=>{
 await session(6,'2027-07-15 23:00','2027-07-16 00:01','2027-07-16 07:00');const s=await read(6);assert.equal(s.deviation_seconds,3660);assert.equal(s.scheduled_start,'2027-07-15T20:00:00.000Z');assert.equal(s.actual_start,'2027-07-15T21:01:00.000Z');
 });
 await t.test('missing or ambiguous DST wall schedule remains Unknown',async()=>{
 await session(7,null,'2027-01-15 19:00',null);assert.equal((await read(7)).punctuality,'schedule_unknown');
 await session(8,'2027-10-31 03:30','2027-10-31 04:10','2027-10-31 07:00');assert.equal((await read(8)).schedule_status,'unknown');
 });
 await t.test('completed session retains actual source end and original arrival delta',async()=>{
 await pool.query(`WITH basis AS(SELECT set_config('aegis.guard_logout_basis','Europe/Athens@'||md5(current_query()),true)) UPDATE guard_sessions SET logout_time='2027-01-16 07:00'::timestamp FROM basis WHERE id=1`);await svc.reconcile();const s=await read(1);assert.equal(s.actual_end,'2027-01-16T05:00:00.000Z');assert.equal(s.deviation_seconds,2830);assert.equal(s.assessment_ended,true);
 });
 await t.test('ownership reassignment hides current attribution and preserves historical snapshot',async()=>{
 await pool.query('UPDATE guards SET site_id=2 WHERE id=1');assert.equal((await svc.current(1)).guards.length,0);assert.equal((await svc.current(2)).guards.length,0);assert.equal((await read(1)).scheduled_start,'2027-01-15T17:00:00.000Z');
 });
 await t.test('authorized filtered export includes every page and every note, with snapshot and no tenant override',async()=>{
 await pool.query('UPDATE guards SET site_id=1 WHERE id=1');await svc.reconcile();
 registerGuardOperationalRoutes({app,pool,requireAuth:(req,res,next)=>{if(req.headers.authorization!=='Bearer synthetic-export')return res.status(401).end();req.auth=auth;next();},service:svc,reporting:{send:async(res,_renderer,html,_name,disposition)=>{exported={html,disposition};res.type('application/pdf').send(Buffer.from('%PDF-SYNTHETIC-TRANSPORT'));}}});
 server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 const request=(suffix,headers={Authorization:'Bearer synthetic-export'})=>fetch(`http://127.0.0.1:${server.address().port}/guards/operational/history${suffix}`,{headers});
 const ids=(await pool.query('SELECT id FROM guard_operational_history WHERE company_id=1')).rows.map(h=>h.id);
 const one=await request('?limit=1');assert.equal((await one.json()).items.length,1);
 for(let n=0;n<25;n++)await pool.query("INSERT INTO guard_operational_actions(company_id,history_id,action,note,actor_name) VALUES(1,$1,'note',$2,'Synthetic Admin')",[ids[0],'Synthetic note '+n]);
 let response=await request('/report/pdf?limit=1&cursor=ignored&company_id=2&technical=true');assert.equal(response.status,200);assert.equal((exported.html.match(/class="operational-record"/g)||[]).length,ids.length);assert.match(exported.html,/Synthetic note 24/);assert.match(exported.html,/Technical Details/);assert.match(exported.html,/Company:<\/strong> Synthetic/);assert.doesNotMatch(exported.html,/Company:<\/strong> Other/);
 response=await request(`/${ids[0]}/report/pdf?disposition=inline`);assert.equal(response.status,200);assert.equal(exported.disposition,'inline');assert.equal((exported.html.match(/class="operational-record"/g)||[]).length,1);assert.doesNotMatch(exported.html,/<h2>Technical Details/);
 response=await request('/report/pdf?severity=critical');assert.equal(response.status,200);assert.match(exported.html,/No authorized records/);
 assert.equal((await request('/report/pdf',{})).status,401);
 for(const a of [{permissions:['guards.view']},{permissions:['exports.view']},{access_mode:'read_only'},{tenant_context_active:true,tenant_context_can_mutate:false}]){auth={user_id:1,effective_company_id:1,permissions:['guards.view','exports.view'],...a};assert.equal((await request('/report/pdf')).status,403);}
 auth={user_id:1,effective_company_id:2,permissions:['guards.view','exports.view']};assert.equal((await request(`/${ids[0]}/report/pdf?company_id=1`)).status,404);
 auth={user_id:1,effective_company_id:1,permissions:['guards.view','exports.view']};assert.equal((await request('/report/pdf?from=bad')).status,400);
 // Create >50 real immutable operational assessments through actual sessions.
 for(let id=100;id<151;id++)await session(id,'2027-01-15 19:00','2027-01-15 19:00');
 assert.equal((await request('/report/pdf')).status,413);assert.equal((await request(`/${ids[0]}/report/pdf`)).status,200);
 await pool.query("INSERT INTO guard_operational_actions(company_id,history_id,action,note,actor_name) SELECT 1,$1,'note','Synthetic budget note','Synthetic Admin' FROM generate_series(1,1976)",[ids[0]]);
 assert.equal((await request(`/${ids[0]}/report/pdf`)).status,413);
 await pool.query("INSERT INTO guard_operational_actions(company_id,history_id,action,note,actor_name) SELECT 1,$1,'note',repeat('&',2000),'Synthetic Admin' FROM generate_series(1,600)",[ids[1]]);
 assert.equal((await request(`/${ids[1]}/report/pdf`)).status,413);

 });
 await t.test('site ownership protection and transfer receipt prevent reuse in a later assessment',async()=>{
 await assert.rejects(pool.query('UPDATE sites SET company_id=2 WHERE id=1'),/identity|company/i);
 // Synthetic immutable receipt exercises defensive provenance rejection even
 // though the existing production identity constraint prohibits this transfer.
 await pool.query(`INSERT INTO guard_operational_source_events(source_type,payload) VALUES('site','{"id":1,"company_id":2}')`);
 assert.equal((await read(1)).scheduled_start,'2027-01-15T17:00:00.000Z');
 const reassessed=await pool.query(`SELECT ${SESSION_SNAPSHOT_FIELDS} FROM (
 SELECT guard_id,site_id,session_id,source_type,source_started_at,clock_timestamp() AS started_at
 FROM guard_operational_history WHERE company_id=1 AND session_id=1 LIMIT 1) h ${SESSION_SNAPSHOT_JOIN}`);
 assert.equal(reassessed.rows[0].shift_snapshot,null);
 });
 }finally{if(server)await new Promise(resolve=>server.close(resolve));await pool.end();await admin.query('DROP DATABASE '+db);await admin.end();}
});
