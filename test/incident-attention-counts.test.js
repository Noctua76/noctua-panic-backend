const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),express=require('express'),{Pool}=require('pg');
const {readOpenIncidentCounts}=require('../incident-attention-counts');
const {createDashboardRbac,routePermission}=require('../auth/dashboard-rbac');
test('aggregate SQL is parameterized, minimal and tenant scoped',async()=>{
 let call;assert.deepEqual(await readOpenIncidentCounts({query:async(sql,params)=>{call={sql,params};return {rows:[{active:'2',in_progress:'3'}]};}},7),{active:2,in_progress:3});assert.deepEqual(call.params,[7]);assert.match(call.sql,/INNER JOIN sites s ON s.id = i.site_id/);assert.match(call.sql,/s.company_id = \$1/);assert.doesNotMatch(call.sql,/SELECT \*|LIMIT|DISTINCT ON|incident_address|guard_name|ai_summary/);
 for(const id of [null,undefined,0,-1,'1 OR TRUE',true])await assert.rejects(readOpenIncidentCounts({query(){throw Error('must not query');}},id));
 for(const row of [{active:null,in_progress:0},{active:-1,in_progress:0},{active:1.5,in_progress:0},{active:'NaN',in_progress:0}])await assert.rejects(readOpenIncidentCounts({query:async()=>({rows:[row]})},7));
});
test('actual monitoring route: RBAC, effective tenant, legacy cards and safe aggregate failure',async()=>{
 const source=fs.readFileSync(require.resolve('../server.js'),'utf8'),start=source.indexOf('app.get("/incidents/site-monitoring"'),end=source.indexOf('\napp.get(',start+20),calls=[],messages=[];
 const identities={one:{effective_company_id:7,permissions:['incidents.view']},two:{effective_company_id:8,permissions:['incidents.view']},owner:{effective_company_id:8,is_system_owner:true,permissions:[],tenant_context_active:true},denied:{effective_company_id:7,permissions:['dashboard.view']}};let fail=false;
 const pool={query:async(sql,params)=>{calls.push({sql,params});if(sql.includes('COUNT(*) FILTER')){if(fail)throw Error('SYNTHETIC PRIVATE DATABASE DETAIL');return {rows:[{active:params[0]===7?'2':'0',in_progress:params[0]===7?'3':'1'}]};}return {rows:[]};}};
 const app=express(),rbac=createDashboardRbac({pool}),requireAuth=(req,res,next)=>{req.auth=identities[req.headers.authorization];if(!req.auth)return res.sendStatus(401);rbac.enforceRequestPermission(req,res,next);};
 vm.runInNewContext(source.slice(start,end),{app,requireAuth,pool,readOpenIncidentCounts,console:{error:code=>messages.push(code)}});assert.equal(routePermission('GET','/incidents/site-monitoring'),'incidents.view');
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const url=`http://127.0.0.1:${server.address().port}/incidents/site-monitoring?company_id=999`;
 try{assert.equal((await fetch(url)).status,401);assert.equal((await fetch(url,{headers:{Authorization:'denied'}})).status,403);assert.equal(calls.length,0);
 for(const [identity,expected]of[['one',{active:2,in_progress:3}],['two',{active:0,in_progress:1}],['owner',{active:0,in_progress:1}]]){const r=await fetch(url,{headers:{Authorization:identity}});assert.equal(r.status,200);assert.deepEqual(await r.json(),{status:'ok',cards:[],open_incident_counts:expected});assert.deepEqual(calls.at(-1).params,[identities[identity].effective_company_id]);}
 fail=true;const r=await fetch(url,{headers:{Authorization:'one'}});assert.deepEqual(await r.json(),{status:'ok',cards:[],open_incident_counts:null});assert.deepEqual(messages,['SITE_MONITORING_COUNTS_UNAVAILABLE']);assert.match(calls[0].sql,/SET\s+status = 'in_progress'/);assert.match(calls[0].sql,/i.auto_reset_time <= NOW\(\)/);
 }finally{await new Promise(r=>server.close(r));}
});
test('real PostgreSQL: multiple incidents per site, tenant isolation, transitions and zero',{skip:!process.env.TEST_DATABASE_URL&&'TEST_DATABASE_URL is not configured'},async()=>{
 const pool=new Pool({connectionString:process.env.TEST_DATABASE_URL}),c=await pool.connect(),schema='attention_'+require('node:crypto').randomBytes(8).toString('hex');
 try{await c.query('BEGIN');await c.query(`CREATE SCHEMA ${schema}`);await c.query(`SET LOCAL search_path TO ${schema}`);await c.query("CREATE TABLE sites(id integer PRIMARY KEY,company_id integer,status text DEFAULT 'active');CREATE TABLE incidents(id integer PRIMARY KEY,site_id integer REFERENCES sites(id),status text,company_id integer);INSERT INTO sites(id,company_id) VALUES(1,7),(2,7),(3,8);INSERT INTO incidents (id,site_id,status) VALUES(1,1,'active'),(2,1,'active'),(3,1,'in_progress'),(4,2,'resolved'),(5,3,'active'),(6,3,'in_progress')");
 assert.deepEqual(await readOpenIncidentCounts(c,7),{active:2,in_progress:1});assert.deepEqual(await readOpenIncidentCounts(c,8),{active:1,in_progress:1});assert.deepEqual(await readOpenIncidentCounts(c,9),{active:0,in_progress:0});await c.query("UPDATE incidents SET status='in_progress' WHERE id=1");assert.deepEqual(await readOpenIncidentCounts(c,7),{active:1,in_progress:2});await c.query("UPDATE incidents SET status='resolved' WHERE site_id IN (1,2)");assert.deepEqual(await readOpenIncidentCounts(c,7),{active:0,in_progress:0});assert.deepEqual(await readOpenIncidentCounts(c,8),{active:1,in_progress:1});
 }finally{await c.query('ROLLBACK');c.release();await pool.end();}
});
