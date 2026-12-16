const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const {Pool}=require('pg');
const {createGuardOperationalService,BATCH_SIZE}=require('../operations/guard-operational');
const root=path.join(__dirname,'..'),url=process.env.TEST_DATABASE_URL;
const fixture=fs.readFileSync(path.join(__dirname,'fixtures/guard-operational-production-schema.sql'),'utf8');
const migration=fs.readFileSync(path.join(root,'database/2026-12-05-guard-operational-intelligence.sql'),'utf8');
// Only the clock is controlled: all source tables, constraints, calendar/ownership
// functions, migration and runtime queries are the verified production schema.
// These two test-only SQL clock functions never exist outside the isolated DB.
async function isolated(clock,fn){
 assert.ok(['127.0.0.1','localhost','::1'].includes(new URL(url).hostname));
 const admin=new Pool({connectionString:url}),db='ops_cursor_'+process.pid+'_'+Date.now();await admin.query('CREATE DATABASE '+db+' TEMPLATE template0');const local=new URL(url);local.pathname='/'+db;
 const pool=new Pool({connectionString:local.toString(),options:'-c search_path=public,pg_catalog -c timezone=UTC',max:4});const errors=[];const service=createGuardOperationalService({pool,logger:{error:(...a)=>errors.push(a)}});
 const q=async(sql,args=[])=>(await pool.query(sql,args)).rows;
 try{
 await pool.query('DROP SCHEMA public CASCADE');await pool.query(fixture);await pool.query('SET search_path=public,pg_catalog;SET check_function_bodies=on');await pool.query('CREATE TABLE _cursor_clock(at timestamptz NOT NULL)');await pool.query('INSERT INTO _cursor_clock VALUES($1)',[clock]);
 await pool.query(`CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT at FROM public._cursor_clock';CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT at FROM public._cursor_clock'`);
 await pool.query(migration);
 await pool.query(fs.readFileSync(path.join(root,'database/2026-12-16-guards-operations-review.sql'),'utf8'));
 await pool.query(`INSERT INTO companies(id,name,site_prefix,timezone) VALUES(1,'Synthetic Company','SYN','Europe/Athens'),(2,'Other Synthetic Company','TWO','America/New_York');
 INSERT INTO sites(id,company_id,name,site_number,site_code) VALUES(1,1,'Synthetic Post',1,'SYN-001'),(2,2,'Other Post',1,'TWO-001');
 INSERT INTO guards(id,full_name,username,site_id) VALUES(1,'Synthetic Guard','cursor-guard',1),(2,'Other Guard','cursor-other',2);
 INSERT INTO patrol_points(id,site_id,point_name) VALUES(1,1,'Synthetic Point'),(2,2,'Other Point');`);
 const setClock=at=>pool.query('UPDATE _cursor_clock SET at=$1',[at]);
 const tick=async(s=service)=>{const work=await s.reconcile();assert.ok(work,JSON.stringify(errors));assert.ok(work.discovery.slotsExpanded<=BATCH_SIZE);assert.ok(work.discovery.scheduleJobs<=BATCH_SIZE);return work;};
 const schedule=async({id=1,site=1,start='10:45',hours=1,created='2027-01-15 08:00:00'}={})=>pool.query(`INSERT INTO patrol_schedules(id,site_id,patrol_point_id,schedule_type,start_time,interval_hours,created_at) VALUES($1,$2,$2,'recurring',$3,$4,$5)`,[id,site,start,hours,created]);
 const job=async(id=1)=>(await q('SELECT *,next_local_at::text AS wall,next_due_at::text AS due FROM guard_operational_discovery_jobs WHERE schedule_id=$1',[id]))[0];
 const occurrences=async(id=1)=>q('SELECT source_key,local_at::text AS wall,scheduled_at::text AS utc FROM guard_operational_occurrences WHERE schedule_id=$1 ORDER BY local_at',[id]);
 await fn({pool,q,local,service,tick,setClock,schedule,job,occurrences,errors});assert.deepEqual(errors,[]);
 }finally{await pool.end();for(let n=0;n<40;n++){if((await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1',[db])).rows[0].n===0)break;if(n===39)throw Error('CURSOR_CONNECTION_CLEANUP_DEADLINE');await new Promise(r=>setTimeout(r,50));}await admin.query('DROP DATABASE '+db);await admin.end();}
}
test('recurring cursor PostgreSQL against complete production schema',{skip:!url,timeout:90000},async t=>{
 await t.test('first future slot clears backlog, stays unchanged before due and materializes once at exact boundary',async()=>isolated('2027-01-15T08:17:38.275162Z',async({pool,q,service,tick,setClock,schedule,job,occurrences})=>{
  await pool.query("INSERT INTO guard_sessions(id,guard_id,site_id,login_time,scheduled_shift_start,scheduled_shift_end) VALUES(1,1,1,NOW() AT TIME ZONE 'Europe/Athens','2027-01-15 10:00','2027-01-15 18:00')");await schedule();
  const work=await tick();assert.equal(work.discovery.slotsExpanded,0);assert.equal((await job()).wall,'2027-01-15 10:45:00');assert.equal(new Date((await job()).due).toISOString(),'2027-01-15T08:45:00.000Z');assert.deepEqual(await occurrences(),[]);assert.equal((await service.current(1)).status,'ready');
  const before=await job();for(let n=0;n<3;n++){const w=await tick();assert.equal(w.discovery.scheduleJobs,0);assert.equal(w.discovery.slotsExpanded,0);}assert.deepEqual(await job(),before);
  await setClock('2027-01-15T08:44:59.999999Z');assert.equal((await tick()).discovery.generated,0);assert.deepEqual(await occurrences(),[]);
  await setClock('2027-01-15T08:45:00Z');assert.equal((await tick()).discovery.generated,1);assert.equal((await occurrences()).length,1);assert.equal((await job()).wall,'2027-01-15 11:45:00');assert.equal((await tick()).discovery.generated,0);assert.equal((await occurrences()).length,1);assert.equal((await service.current(1)).status,'ready');
 }));
 await t.test('persisted production activation-floor cursor self-heals on separate-process restart with no source/signature change',async()=>isolated('2027-01-15T08:17:38.275162Z',async({pool,q,local,tick,schedule,job,occurrences})=>{
  await schedule();await tick();const signature=(await job()).signature;const source=await q('SELECT * FROM patrol_schedules');
  // Reproduce the old persisted row ONLY in this isolated synthetic database.
  await pool.query("UPDATE guard_operational_discovery_jobs SET next_local_at=(SELECT activated_at AT TIME ZONE 'Europe/Athens' FROM guard_operational_runtime),next_due_at=NOW()-INTERVAL '1 minute'");
  const script=`const{Pool}=require('pg');const{createGuardOperationalService}=require('./operations/guard-operational');const p=new Pool({connectionString:process.env.AEGIS_CURSOR_TEST_URL,options:'-c search_path=public,pg_catalog -c timezone=UTC'});createGuardOperationalService({pool:p}).reconcile().then(w=>{if(!w)throw Error('RESTART_FAILED');console.log(JSON.stringify(w));return p.end()}).catch(()=>process.exit(1));`;
  const w=JSON.parse(execFileSync(process.execPath,['-e',script],{cwd:root,env:{...process.env,AEGIS_CURSOR_TEST_URL:local.toString()},encoding:'utf8',timeout:15000}).trim());assert.equal(w.discovery.catalogRows,0);assert.equal(w.discovery.scheduleJobs,1);assert.equal(w.discovery.generated,0);assert.equal((await job()).signature,signature);assert.equal((await job()).wall,'2027-01-15 10:45:00');assert.deepEqual(await q('SELECT * FROM patrol_schedules'),source);assert.deepEqual(await occurrences(),[]);assert.equal((await tick()).discovery.scheduleJobs,0);
 }));
 await t.test('overdue persisted cursor recovers all due slots across downtime in bounded progressing pages and prioritizes a new Panic',async()=>isolated('2027-01-15T08:17:38Z',async({pool,q,service,tick,setClock,schedule,job,occurrences})=>{
  await schedule();await tick();await pool.query("UPDATE guard_operational_discovery_jobs SET next_local_at=(SELECT activated_at AT TIME ZONE 'Europe/Athens' FROM guard_operational_runtime),next_due_at=NOW()");
  await setClock('2027-02-03T02:17:38Z');const panic=(await q("INSERT INTO incidents(company_id,site_id,guard_ref,status,trigger_time) VALUES(1,1,1,'active',NOW()) RETURNING id"))[0].id;
  const first=await tick();assert.ok(first.critical>0);assert.equal(first.discovery.slotsExpanded,200);assert.ok((await q('SELECT id FROM guard_operational_history WHERE incident_id=$1 AND ended_at IS NULL',[panic])).length);
  const second=await tick(),third=await tick();assert.equal(second.discovery.slotsExpanded,200);assert.equal(third.discovery.slotsExpanded,50);const rows=await occurrences();assert.equal(rows.length,450);assert.equal(new Set(rows.map(r=>r.source_key)).size,450);
  const gaps=await q(`SELECT count(*)::int AS n FROM generate_series(timestamp '2027-01-15 10:45',timestamp '2027-01-15 10:45'+449*INTERVAL '1 hour',INTERVAL '1 hour') expected(at) WHERE NOT EXISTS(SELECT 1 FROM guard_operational_occurrences o WHERE o.schedule_id=1 AND o.local_at=expected.at)`);assert.equal(gaps[0].n,0);assert.ok(new Date((await job()).due)>new Date('2027-02-03T02:17:38Z'));assert.equal((await tick()).discovery.slotsExpanded,0);
  console.log('CURSOR_DOWNTIME_EVIDENCE',JSON.stringify({dueSlots:450,pages:[first.discovery.slotsExpanded,second.discovery.slotsExpanded,third.discovery.slotsExpanded],duplicates:0,skipped:0,newPanicFirstPass:true,unchangedNextPassSlots:0}));
 }));
 for(const c of [
  {name:'winter overnight',clock:'2027-01-15T21:50:00Z',created:'2027-01-15 12:00',start:'00:15',hours:24,wall:'2027-01-16 00:15:00',due:'2027-01-15T22:15:00.000Z'},
  {name:'summer offset',clock:'2027-07-15T07:17:00Z',created:'2027-07-15 12:00',start:'10:45',hours:24,wall:'2027-07-15 10:45:00',due:'2027-07-15T07:45:00.000Z'},
  {name:'DST spring gap follows native existing slot conversion',clock:'2027-03-28T00:55:00Z',created:'2027-03-28 12:00',start:'03:30',hours:24,wall:'2027-03-28 03:30:00',due:'2027-03-28T01:30:00.000Z'},
  {name:'DST fall fold follows native existing standard-time choice',clock:'2027-10-31T00:25:00Z',created:'2027-10-31 12:00',start:'03:30',hours:24,wall:'2027-10-31 03:30:00',due:'2027-10-31T01:30:00.000Z'},
 ])await t.test(c.name,async()=>isolated(c.clock,async({tick,setClock,schedule,job,occurrences})=>{
  await schedule(c);await tick();const j=await job();assert.equal(j.wall,c.wall);assert.equal(new Date(j.due).toISOString(),c.due);assert.deepEqual(await occurrences(),[]);await setClock(new Date(Date.parse(c.due)-1).toISOString());assert.equal((await tick()).discovery.generated,0);await setClock(c.due);assert.equal((await tick()).discovery.generated,1);assert.equal((await occurrences()).length,1);assert.equal((await tick()).discovery.generated,0);
 }));
 await t.test('tenant-specific future slots and real inactive calendar do not invent ownership or Attention',async()=>isolated('2027-01-15T08:17:00Z',async({pool,q,service,tick,setClock,schedule,job,occurrences})=>{
  await pool.query("INSERT INTO guard_sessions(id,guard_id,site_id,login_time,scheduled_shift_start,scheduled_shift_end) VALUES(1,1,1,'2027-01-15 10:00','2027-01-15 10:00','2027-01-15 18:00');INSERT INTO company_inactive_intervals(company_id,started_at,ended_at) VALUES(1,'2027-01-15T08:30:00Z','2027-01-15T09:00:00Z')");await schedule();await schedule({id:2,site:2,start:'03:45'});await tick();assert.equal(new Date((await job(1)).due).toISOString(),'2027-01-15T08:45:00.000Z');assert.equal(new Date((await job(2)).due).toISOString(),'2027-01-15T08:45:00.000Z');
  await setClock('2027-01-15T08:45:00Z');await tick();assert.equal((await occurrences(1)).length,1);assert.equal((await occurrences(2)).length,1);assert.equal((await q("SELECT count(*)::int AS n FROM guard_operational_history WHERE severity='attention'")).at(0).n,0);assert.ok((await service.current(1)).guards.every(g=>g.guard_id===1));assert.equal((await service.current(2)).guards.length,0);assert.equal((await service.current(1)).status,'ready');
 }));
 console.log('CURSOR_FIRST_FUTURE_EVIDENCE',JSON.stringify({completeProductionSchema:true,firstFuture:true,microsecondBoundary:true,existingFloorCursorAutoRecovery:true,separateNodeRestart:true,unchangedCyclesNoBacklog:true,dueSlotsNotSkippedOrDuplicated:true,winterSummerOvernightDst:true,calendarAndTenantIsolation:true,productionChanges:false}));
});
