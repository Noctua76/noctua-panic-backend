const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {Pool} = require('pg');
const express = require('express');
const {sendPdf} = require('../reports/shift-reports');
const {runMigrations} = require('../database/run-migrations');
const {createGuardOperationalService} = require('../operations/guard-operational');
const {readWorkspaceIncident} = require('../operations/guard-workspace');
const {registerGuardOperationalRoutes} = require('../operations/guard-operational-routes');

const url = process.env.TEST_DATABASE_URL;
const workspace = '/guards/operational/workspace';
const reviewPath = `${workspace}/reviews/1/1/10`;

test('Guards & Operations: scheduled closure, independent review receipts, audit, access and exports', {skip:!url,timeout:90000}, async t=>{
  assert.ok(['127.0.0.1','localhost','::1'].includes(new URL(url).hostname));
  const admin=new Pool({connectionString:url}), database=`guards_workspace_${process.pid}`;
  await admin.query(`CREATE DATABASE ${database} TEMPLATE template0`);
  const isolated=new URL(url);
  isolated.pathname='/'+database;
  const pool=new Pool({connectionString:isolated.toString(),options:'-c timezone=UTC'});
  const service=createGuardOperationalService({pool});
  let server;
  try {
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query(fs.readFileSync(path.join(__dirname,'fixtures/guard-operational-production-schema.sql'),'utf8'));
    await pool.query('SET search_path=public,pg_catalog;SET check_function_bodies=on');
    const snapshot=fs.readFileSync(path.join(__dirname,'../database/run-migrations.js'),'utf8');
    const before=[...snapshot.matchAll(/"(2026-[^"]+\.sql)"/g)].map(m=>m[1]).filter(name=>name<'2026-12-05');
    await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    await pool.query('INSERT INTO schema_migrations(name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING',[before]);
    await runMigrations(pool);
    await pool.query(`
      INSERT INTO companies(id,name,site_prefix,timezone,status) VALUES(1,'Synthetic Alpha','AAA','Europe/Athens','active'),(2,'Synthetic Beta','BBB','Europe/Athens','pilot');
      INSERT INTO sites(id,company_id,name,location,status,site_number,site_code) VALUES(1,1,'Synthetic North','Athens','active',1,'AAA-001'),(2,2,'Synthetic South','Athens','active',1,'BBB-001');
      INSERT INTO guards(id,site_id,full_name,username,password_hash) VALUES(1,1,'Guard Alpha','testg','unused'),(2,1,'Guard Beta','testg2','unused');
      INSERT INTO users(id,company_id,full_name,username,password_hash) VALUES(1,1,'Synthetic Supervisor','fixture-admin','unused'),(2,1,'Synthetic Second','fixture-supervisor','unused');
      INSERT INTO guard_sessions(id,guard_id,site_id,login_time,logout_time,scheduled_shift_start,scheduled_shift_end)
        VALUES(10,1,1,'2026-12-01 07:00','2026-12-01 10:00','2026-12-01 07:00','2026-12-01 15:00'),
          (20,1,1,now() AT TIME ZONE 'Europe/Athens',now() AT TIME ZONE 'Europe/Athens',
            (now() AT TIME ZONE 'Europe/Athens')-interval '2 hours',(now() AT TIME ZONE 'Europe/Athens')+interval '2 hours'),
          (21,2,1,now() AT TIME ZONE 'Europe/Athens',NULL,
            (now() AT TIME ZONE 'Europe/Athens')-interval '2 hours',(now() AT TIME ZONE 'Europe/Athens')+interval '2 hours');
      UPDATE guard_operational_runtime SET last_success_at=clock_timestamp(), activated_at=clock_timestamp()-interval '30 days';
    `);
    const insertMissed = async (id, session, local) => {
      await pool.query(`INSERT INTO guard_operational_occurrences
        (company_id,source_key,site_id,schedule_type,local_at,timezone,scheduled_at,correction_key,owner_count)
        VALUES(1,$1,1,'manual',$2,'Europe/Athens',$2::timestamp AT TIME ZONE 'Europe/Athens',$1,1)`,[id,local]);
      await pool.query(`INSERT INTO guard_operational_patrol_observations
        (company_id,source_key,guard_id,site_id,session_id,schedule_type,scheduled_at,missed_at,correction_key)
        SELECT company_id,source_key,1,site_id,$2,'manual',scheduled_at,scheduled_at+interval '5 minutes',correction_key
        FROM guard_operational_occurrences WHERE company_id=1 AND source_key=$1`,[id,session]);
      await pool.query(`INSERT INTO guard_operational_history
        (company_id,guard_id,site_id,session_id,guard_name,site_name,operational_state,severity,reason_code,description,source_type,source_key)
        VALUES(1,1,1,$1,'Guard Alpha','Synthetic North','attention','attention','PATROL_MISSED','Patrol not completed','patrol',$2)`,[session,id]);
    };
    await insertMissed('test:historic:1',10,'2026-12-01 08:00');
    await insertMissed('test:historic:2',10,'2026-12-01 08:00');
    await insertMissed('test:outside:1',10,'2026-12-01 06:00');
    const {rows:[currentSlot]}=await pool.query("SELECT ((now() AT TIME ZONE 'Europe/Athens')-interval '1 hour')::text AS slot");
    await insertMissed('test:early-logout',20,currentSlot.slot);
    const app=express();
    app.use(express.json());
    const reportHtml=[];
    const pdfDir=process.env.AEGIS_WORKSPACE_PDF_DIR;
    const savePdf=async (response,filename)=>{
      assert.equal(response.status,200);
      const bytes=Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.subarray(0,5).toString(),'%PDF-');
      if(pdfDir)fs.writeFileSync(path.join(pdfDir,filename),bytes);
    };
    if(pdfDir)fs.mkdirSync(pdfDir,{recursive:true});
    const send=async(res,renderer,html,filename,disposition)=>{
      reportHtml.push(html);
      if(pdfDir)return sendPdf(res,renderer,html,filename,disposition);
      res.type('pdf').send(Buffer.from('%PDF-test'));
    };
    registerGuardOperationalRoutes({app,pool,service,reporting:{send},requireAuth:(req,_res,next)=>{
      const mode=req.get('x-mode');
      req.auth={effective_company_id:mode==='other'?2:1,user_id:mode==='second'?2:1,username:mode==='second'?'Second':'Supervisor',
        access_mode:mode==='read-only'?'read_only':'standard',permissions:['guards.view','exports.view',...(mode==='no-incidents'?[]:['incidents.view']),...(mode==='viewer'?[]:['guards.manage'])]};
      next();
    }});
    server=app.listen(0,'127.0.0.1');
    await new Promise(resolve=>server.once('listening',resolve));
    const base=`http://127.0.0.1:${server.address().port}`;
    const get=async (route,mode)=>fetch(base+route,{headers:mode?{'x-mode':mode}:{}});
    const post=async (body,mode,route=reviewPath)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',...(mode?{'x-mode':mode}:{})},body:JSON.stringify(body)});
    const load=async()=> (await get(reviewPath)).json();
    let revision, completed;
    await t.test('distinct source patrols group by confirmed ended shift while early logout stays in Attention',async()=>{
      await pool.query('SET search_path=public,pg_catalog;SET check_function_bodies=on');
    const snapshot=await service.current(1);
      assert.equal(snapshot.status,'ready');
      assert.equal(snapshot.workspace.reviews.count,1);
      assert.equal(snapshot.workspace.reviews.items[0].patrol_count,2);
      assert.equal(snapshot.guards[0].causes.length,2);
      const review=await load();
      assert.equal(review.review.session_id,10);
      assert.equal(review.patrols.length,2);
      revision=review.review.revision;
      assert.equal((await get(reviewPath,'other')).status,404);
      assert.equal((await post({action:'completed',revision,request_id:randomUUID()},'viewer')).status,403);
      assert.equal((await post({action:'completed',revision,request_id:randomUUID()},'read-only')).status,403);
      assert.equal((await get(reviewPath+'/pdf','read-only')).status,403);
    });
    await t.test('acknowledgements and notes preserve classification; concurrent completion and replay produce one receipt',async()=>{
      const a=await load();
      const original=a.patrols[0].history_id;
      const ack=await fetch(base+`/guards/operational/history/${original}/acknowledge`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request_id:randomUUID()})});
      assert.equal(ack.status,200);
      const note=await post({action:'note',revision,request_id:randomUUID(),note:'<script>Review audit</script>'});
      assert.equal(note.status,200);
      assert.equal((await load()).review.revision,revision);
      const first={action:'completed',revision,request_id:randomUUID(),note:'Confirmed by operator'};
      const second={...first,request_id:randomUUID()};
      const jobs=await Promise.all([post(first),post(second,'second')]);
      assert.deepEqual(jobs.map(x=>x.status).sort(),[200,409]);
      const winner=jobs[0].status===200?0:1;
      completed=(await jobs[winner].json()).receipt;
      const replay=await post(winner===0?first:second,winner===0?undefined:'second');
      assert.equal((await replay.json()).receipt.id,completed.id);
      assert.equal((await service.current(1)).workspace.reviews.count,0);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM guard_operational_history WHERE reason_code='PATROL_MISSED' AND ended_at IS NULL")).rows[0].n,4);
      await savePdf(await get(reviewPath+'/pdf?disposition=inline'),'Shift-Review.pdf');
      assert.match(reportHtml[0],/&lt;script&gt;Review audit&lt;\/script&gt;/);
      assert.match(reportHtml[0],/Confirmed by operator/);
    });
    await t.test('material revision reopens review and original snapshot is accessible',async()=>{
      await insertMissed('test:historic:3',10,'2026-12-01 09:00');
      assert.equal((await service.current(1)).workspace.reviews.count,1);
      assert.notEqual((await load()).review.revision,revision);
      const historical=await (await get(reviewPath+'?revision='+revision)).json();
      assert.equal(historical.receipt.id,completed.id);
      assert.equal(historical.patrols.length,2);
      const history=await (await get(workspace+'/history/reviews?site_id=1')).json();
      assert.deepEqual(history.items.map(r=>r.state).sort(),['completed','pending']);
    });
    await t.test('assignment totals count occurrences and retain transitions without assigning a guard',async()=>{
      await pool.query(`INSERT INTO guard_operational_occurrences
        (company_id,source_key,site_id,schedule_type,local_at,timezone,scheduled_at,correction_key,owner_count,coverage_limited)
        VALUES(1,'test:ambiguous:1',1,'manual',$1,'Europe/Athens',$1::timestamp AT TIME ZONE 'Europe/Athens','test:ambiguous:1',2,true),
        (1,'test:ambiguous:2',1,'manual',$1,'Europe/Athens',$1::timestamp AT TIME ZONE 'Europe/Athens','test:ambiguous:2',2,true)`,[currentSlot.slot]);
      const queue=(await service.current(1)).workspace.assignments;
      assert.equal(queue.count,2);
      assert.equal(queue.items.length,1);
      const detail=workspace+'/assignments/1/'+queue.items[0].day;
      const issues=await (await get(detail)).json();
      assert.equal(issues.items.length,2);
      assert.equal(issues.items[0].candidates.length,2);
      assert.equal((await get(detail,'other')).status,404);
      await pool.query("UPDATE guard_operational_occurrences SET coverage_limited=false WHERE source_key='test:ambiguous:2'");
      assert.equal((await service.current(1)).workspace.assignments.count,1);
      const history=await (await get(detail)).json();
      assert.equal(history.history.length,3);
      assert.equal(history.history[0].basis,'reassessment');
      await savePdf(await get(detail+'/pdf'),'Assignment-Investigation.pdf');
      assert.match(reportHtml.at(-1),/Multiple eligible guard sessions/);
      await pool.query(`INSERT INTO guard_ops_assignment_history(company_id,occurrence_id,site_id,local_day,at,active,basis,occurrence)
        SELECT company_id,id,site_id,local_at::date,clock_timestamp(),false,'fixture audit action',to_jsonb(o)
        FROM guard_operational_occurrences o CROSS JOIN generate_series(1,51) WHERE source_key='test:ambiguous:2'`);
      assert.equal((await get(detail+'/pdf')).status,200);
      assert.equal((reportHtml.at(-1).match(/fixture audit action/g)||[]).length,51);
    });
    await t.test('63 analogous historical patrols group into six distinct shifts with no live Attention accumulation',async()=>{
      const quantities=[13,11,12,11,11,5];
      for (let i=0;i<quantities.length;i++) {
        const session=101+i,day=`2026-11-${21+i}`;
        await pool.query(`INSERT INTO guard_sessions(id,guard_id,site_id,login_time,logout_time,scheduled_shift_start,scheduled_shift_end)
          VALUES($1,1,1,$2::timestamp,$3::timestamp,$2::timestamp,$4::timestamp)`,[session,`${day} 07:00`,`${day} 11:00`,`${day} 15:00`]);
        for(let n=0;n<quantities[i];n++)await insertMissed(`fixture:${session}:${n}`,session,`${day} 08:${String(n).padStart(2,'0')}`);
      }
      const snapshot=await service.current(1);
      const groups=snapshot.workspace.reviews.items.filter(r=>r.session_id>=101);
      assert.deepEqual(groups.reverse().map(r=>r.patrol_count),quantities);
      assert.equal(snapshot.guards[0].causes.length,2);
    });
    await t.test('shift review pages reconcile completed revisions and clamp a page that is no longer available',async()=>{
      await pool.query(`
        INSERT INTO guard_sessions(id,guard_id,site_id,login_time,logout_time,scheduled_shift_start,scheduled_shift_end)
        SELECT session,1,1,shift_start,shift_start+interval '4 hours',shift_start,shift_start+interval '8 hours'
        FROM generate_series(200,233) session
        CROSS JOIN LATERAL (SELECT timestamp '2026-09-01 07:00'+(session-200)*interval '1 day' AS shift_start) scheduled`);
      for(let session=200;session<=233;session++){
        const day=new Date(Date.UTC(2026,8,1+session-200)).toISOString().slice(0,10);
        await insertMissed(`page:${session}`,session,`${day} 08:00`);
      }
      const readPage=async offset=>(await service.current(1,offset)).workspace.reviews;
      const first=await readPage(0), second=await readPage(20), third=await readPage(40);
      assert.equal(first.count,41);
      assert.equal(first.items.length,20);
      assert.equal(second.count,41);
      assert.equal(second.items.length,20);
      assert.equal(third.count,41);
      assert.equal(third.items.length,1);
      const identities=[...first.items,...second.items,...third.items].map(r=>r.session_id);
      assert.equal(new Set(identities).size,41);
      const target=third.items[0];
      const route=`${workspace}/reviews/${target.site_id}/${target.guard_id}/${target.session_id}`;
      const body={action:'completed',revision:target.revision,request_id:randomUUID()};
      // The write committed, even if its response was not read by the initiating client.
      assert.equal((await post(body,undefined,route)).status,200);
      const clamped=await readPage(40);
      assert.equal(clamped.offset,20);
      assert.equal(clamped.previous,0);
      assert.equal(clamped.next,null);
      assert.equal(clamped.count,40);
      assert.equal(clamped.items.length,20);
      assert.ok(!clamped.items.some(row=>row.session_id===target.session_id));
      const saved=await (await get(route)).json();
      assert.equal(saved.receipt.revision,target.revision);
      const replay=await (await post(body,undefined,route)).json();
      assert.equal(replay.receipt.id,saved.receipt.id);
      const other=clamped.items[4];
      assert.equal((await post({action:'completed',revision:other.revision,request_id:randomUUID()},'second',
        `${workspace}/reviews/${other.site_id}/${other.guard_id}/${other.session_id}`)).status,200);
      const refreshed=await readPage(20);
      assert.equal(refreshed.count,39);
      assert.equal(refreshed.items.length,19);
      assert.ok(!refreshed.items.some(row=>row.session_id===other.session_id));
      assert.equal((await service.current(2,20)).workspace.reviews.count,0);
      assert.equal((await service.current(2,20)).workspace.reviews.offset,0);
    });
    await t.test('focused monitoring reads the exact tenant incident through external resolution even with a newer site incident',async()=>{
      await pool.query(`INSERT INTO incidents(id,company_id,site_id,guard_ref,status,incident_ref,trigger_time)
        VALUES(900,1,1,1,'active','SYN-900',now()-interval '10 minutes'),
              (901,1,1,1,'active','SYN-901',now())`);
      assert.equal((await get(workspace+'/incidents/900','no-incidents')).status,403);
      assert.equal((await get(workspace+'/incidents/900','other')).status,404);
      const original=await readWorkspaceIncident(pool,1,900,true);
      assert.equal(String(original.incidentDbId),'900');
      assert.equal(original.incidentId,'SYN-900');
      assert.equal(original.status,'active');
      await pool.query("UPDATE incidents SET status='in_progress' WHERE id=900");
      assert.equal((await readWorkspaceIncident(pool,1,900,true)).status,'in_progress');
      await pool.query("UPDATE incidents SET status='resolved',resolved_time=now() WHERE id=900");
      assert.equal((await readWorkspaceIncident(pool,1,900,true)).status,'resolved');
      assert.equal(await readWorkspaceIncident(pool,2,900,true),null);
      assert.equal((await readWorkspaceIncident(pool,1,901,true)).status,'active');
      assert.equal((await get(workspace+'/incidents/900')).status,404);
    });
  } finally {
    if(server)await new Promise(resolve=>server.close(resolve));
    await pool.end();
    await admin.query(`DROP DATABASE ${database}`);
    await admin.end();
  }
});
