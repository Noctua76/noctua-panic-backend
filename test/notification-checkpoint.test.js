const test=require('node:test'),assert=require('node:assert/strict');
const {sources,emptyCheckpoint,appendCheckpoint,validateCheckpoint,extendsCheckpoint,collect,publish}=require('../release/notification-checkpoint.cjs');
const source=sources[0],id='guard.patrol_reminder_minutes';
const record=(n,value=15)=>({id:n,deployment_id:n+1000,sha:n.toString(16).padStart(40,'0'),at:new Date(Date.parse(source.seedAt)+n*60000).toISOString(),environment:source.environment,status_actor_id:68434857,status_actor_login:'railway-app[bot]',snapshot:{version:1,parameters:{...source.seed,[id]:{...source.seed[id],value}}}});
test('durable receipts dedupe retries, retain unchanged releases and accept out-of-order success/rollback',()=>{
 let cp=emptyCheckpoint(source);const records=Array.from({length:240},(_,n)=>record(n+1,n<100?16:15));
 cp=appendCheckpoint(cp,records.reverse(),source);assert.equal(cp.receipts.length,240);
 assert.deepEqual(appendCheckpoint(cp,records,source),cp);assert.equal(validateCheckpoint(cp,source).digest,cp.digest);
 assert.equal(extendsCheckpoint(cp,emptyCheckpoint(source)),true);assert.equal(extendsCheckpoint(emptyCheckpoint(source),cp),false);
 assert.throws(()=>appendCheckpoint(cp,[record(1,17)],source),/CONFLICTING_RECEIPT/);
 assert.throws(()=>validateCheckpoint({...cp,receipts:[]},source),/INVALID_CHECKPOINT/);
});
test('complete reconciliation paginates beyond 50/100 deployments AND 100 statuses; never silently truncates',async()=>{
 const calls=[];const api=async p=>{calls.push(p);
  if(p.startsWith('deployments?')){const page=Number(new URL('https://x/'+p).searchParams.get('page'));return page<=2?Array.from({length:100},(_,i)=>({id:(page-1)*100+i+1,sha:source.seedSha,environment:source.environment})):[];}
  const statusPage=Number(new URL('https://x/'+p).searchParams.get('page'));const deploymentId=Number(p.split('/')[1]);
  return statusPage===1?Array.from({length:100},(_,i)=>({id:deploymentId*1000+i+1,state:'success',created_at:new Date(Date.parse(source.seedAt)+60000).toISOString(),creator:{id:68434857,login:'railway-app[bot]'}})):[];
 };
 const result=await collect(api,source,{},true);assert.equal(result.records.length,20000);assert.equal(result.reconciliation.deployment_count,200);
 assert.ok(calls.some(p=>p.includes('page=3')));assert.ok(calls.some(p=>p.includes('/200/statuses')));
});
test('event path captures reactivated old deployment IDs and known baseline snapshots without API source evaluation',async()=>{
 const r=record(10);r.sha=source.seedSha;r.deployment_id=source.seedId;
 const result=await collect(async()=>{throw Error('unexpected API')},source,{deployment:{id:r.deployment_id,sha:r.sha,environment:r.environment},deployment_status:{id:r.id,state:'success',created_at:r.at,creator:{id:r.status_actor_id,login:r.status_actor_login}}},false);
 assert.equal(result.records[0].deployment_id,source.seedId);assert.deepEqual(result.records[0].snapshot.parameters,source.seed);
});
test('reconciliation errors do not yield a publishable partial checkpoint',async()=>{
 await assert.rejects(collect(async p=>{if(p.startsWith('deployments?'))return [{id:1,sha:source.seedSha,environment:source.environment}];throw Error('synthetic quota');},source,{},true),/synthetic quota/);
});
function fakeGit(initial=null,conflict=false){let head=initial?'a'.repeat(40):null,cp=initial;const commits=new Map(),trees=new Map(),calls=[];let n=1;
 return {calls,get checkpoint(){return cp;},api:async(p,method='GET',body)=>{calls.push({p,method,body});
  if(p.startsWith('git/ref/')){if(!head){const e=Error('missing');e.status=404;throw e;}return {object:{sha:head}};}
  if(p.startsWith('contents/'))return {content:Buffer.from(JSON.stringify(cp)).toString('base64')};
  if(p==='git/trees'){const sha=String(n++).padStart(40,'0');trees.set(sha,JSON.parse(body.tree[0].content));return {sha};}
  if(p==='git/commits'){const sha=String(n++).padStart(40,'0');commits.set(sha,trees.get(body.tree));return {sha};}
  if(p.startsWith('git/refs')){assert.notEqual(body.force,true);if(conflict){conflict=false;cp=appendCheckpoint(cp||emptyCheckpoint(source),[record(2,16)],source);head='b'.repeat(40);const e=Error('conflict');e.status=422;throw e;}
   cp=commits.get(body.sha);head=body.sha;return {object:{sha:head}};}
  throw Error('unexpected fake git path');
 }};}
test('orphan metadata ref contains only public JSON; retry is no-op; restart resumes durable ledger',async()=>{
 const git=fakeGit();const first=await publish(git.api,source,[record(1)],undefined);assert.equal(first.status,'checkpointed');
 assert.equal(git.checkpoint.receipts.length,1);const again=await publish(git.api,source,[record(1)],undefined);assert.equal(again.status,'unchanged');
 assert.deepEqual(git.calls.find(c=>c.p==='git/commits').body.parents,[]);
 assert.deepEqual(git.calls.find(c=>c.p==='git/trees').body.tree.map(t=>t.path),['checkpoint.json']);
 const fresh=fakeGit(JSON.parse(JSON.stringify(git.checkpoint)));await publish(fresh.api,source,[record(3,16)],undefined);assert.equal(fresh.checkpoint.receipts.length,2);
});
test('optimistic ref retry merges a concurrent writer without force-pushing or losing receipts',async()=>{
 const git=fakeGit(emptyCheckpoint(source),true);await publish(git.api,source,[record(1)],undefined);assert.deepEqual(git.checkpoint.receipts.map(r=>r.id),[1,2]);
 assert.ok(git.calls.filter(c=>c.method==='PATCH').every(c=>c.body.force===false));
});
test('writer source snapshots and malformed actor metadata are parsed only as bounded data',async()=>{
 const r=record(4);const api=async()=>({encoding:'base64',content:Buffer.from(JSON.stringify(r.snapshot)).toString('base64')});
 const event={deployment:{id:r.deployment_id,sha:r.sha,environment:r.environment},deployment_status:{id:r.id,state:'success',created_at:r.at,creator:{id:1,login:'<script>'}}};
 const {records}=await collect(api,source,event,false);assert.equal(records[0].status_actor_id,null);assert.equal(records[0].status_actor_login,null);
 await assert.rejects(collect(async()=>({encoding:'base64',content:'x'.repeat(16001)}),source,event,false),/SNAPSHOT_UNAVAILABLE/);
});
test('application and standalone release writer use identical reviewed source seeds',()=>{
 const {SOURCES}=require('../settings/notification-history');
 for(const source of sources)for(const key of ['repo','environment','seedId','seedSha','seedAt','path','seed'])assert.deepEqual(source[key],SOURCES.find(s=>s.repo===source.repo)[key]);
});
test('build hydration retains verified local history on outage/404 and prefers newer verified remote receipts',async()=>{
 const {bundle}=require('../release/bundle-notification-history.cjs');
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aegis-build-fallback-')),output=path.join(dir,'bundle.json');
 const status=()=>JSON.parse(fs.readFileSync(path.join(dir,'bundle.verification.json'),'utf8'));
 try {
  const cp=appendCheckpoint(emptyCheckpoint(source),[record(1)],source);
  await bundle({output,localPaths:[],fetchImpl:async url=>({ok:true,status:200,text:async()=>JSON.stringify(url.includes(source.repo)?cp:emptyCheckpoint(sources[1]))})});
  const before=fs.readFileSync(output,'utf8');assert.equal(status()[source.repo].status,'current');
  for(const fetchImpl of [async()=>{throw Error('synthetic outage');},async()=>({ok:false,status:404}),async()=>({ok:true,status:200,text:async()=>'{invalid'})]){
   await bundle({output,localPaths:[],fetchImpl});
   assert.equal(fs.readFileSync(output,'utf8'),before);assert.equal(status()[source.repo].status,'unavailable');
   assert.equal(status()[source.repo].selected_from,'verified_local_or_bundled');
  }
  const newer=appendCheckpoint(cp,[record(2,16)],source);
  await bundle({output,localPaths:[],fetchImpl:async url=>({ok:true,status:200,text:async()=>JSON.stringify(url.includes(source.repo)?newer:emptyCheckpoint(sources[1]))})});
  assert.equal(JSON.parse(fs.readFileSync(output))[source.repo].receipts.length,2);assert.equal(status()[source.repo].status,'current');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('offline build without valid local metadata uses accepted baseline, never an invented change',async()=>{
 const {bundle}=require('../release/bundle-notification-history.cjs'),{deriveHistory}=require('../settings/notification-history');
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aegis-build-baseline-')),output=path.join(dir,'bundle.json');
 try {
  fs.writeFileSync(output,'null');
  const cp=await bundle({output,localPaths:[],fetchImpl:async()=>{throw Error('offline');}});
  assert.deepEqual(cp[source.repo],emptyCheckpoint(source));const history=deriveHistory(source,cp[source.repo].receipts);
  assert.equal(history[id].last_changed_at,'2026-09-17T21:15:44Z');assert.equal(history['guard.patrol_reminders'].last_changed_at,null);
  const verification=JSON.parse(fs.readFileSync(path.join(dir,'bundle.verification.json'),'utf8'));
  assert.equal(verification[source.repo].status,'unavailable');assert.equal(verification[source.repo].selected_from,'accepted_baseline');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('build fallback merges valid local checkpoints, refuses conflicts/regressions and handles per-source partial availability',async()=>{
 const {bundle}=require('../release/bundle-notification-history.cjs');const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aegis-build-merge-')),output=path.join(dir,'bundle.json'),mirror=path.join(dir,'mirror.json');
 try{
  const a=appendCheckpoint(emptyCheckpoint(source),[record(1)],source),b=appendCheckpoint(a,[record(2,16)],source);
  fs.writeFileSync(output,JSON.stringify({[source.repo]:a}));fs.writeFileSync(mirror,JSON.stringify({[source.repo]:b}));
  await bundle({output,localPaths:[mirror],fetchImpl:async url=>({ok:true,status:200,text:async()=>JSON.stringify(url.includes(source.repo)?a:emptyCheckpoint(sources[1]))})});
  assert.equal(JSON.parse(fs.readFileSync(output))[source.repo].digest,b.digest);
  let status=JSON.parse(fs.readFileSync(path.join(dir,'bundle.verification.json')));assert.equal(status[source.repo].status,'unavailable');assert.equal(status[sources[1].repo].status,'current');
  const conflict=appendCheckpoint(emptyCheckpoint(source),[record(1,99)],source);
  await bundle({output,localPaths:[mirror],fetchImpl:async()=>({ok:true,status:200,text:async()=>JSON.stringify(conflict)})});
  assert.equal(JSON.parse(fs.readFileSync(output))[source.repo].digest,b.digest);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('bounded build deadline selects verified fallback instead of blocking the operational build',async()=>{
 const {bundle}=require('../release/bundle-notification-history.cjs');const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aegis-build-timeout-')),output=path.join(dir,'bundle.json');
 try{
  const cp=appendCheckpoint(emptyCheckpoint(source),[record(1)],source);fs.writeFileSync(output,JSON.stringify({[source.repo]:cp}));
  const result=await bundle({output,localPaths:[],deadlineMs:10,fetchImpl:async(_url,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('synthetic deadline')),{once:true}))});
  assert.equal(result[source.repo].digest,cp.digest);
  const status=JSON.parse(fs.readFileSync(path.join(dir,'bundle.verification.json')));assert.equal(status[source.repo].status,'unavailable');assert.equal(status[sources[1].repo].status,'unavailable');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('cold replacement reads a frozen build checkpoint without disk mirror or either GitHub transport',()=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aegis-cold-container-'));
 try {
  for(const folder of ['settings','release'])fs.mkdirSync(path.join(dir,folder));
  for(const name of ['settings/notification-history.js','settings/notification-history-baseline.json','settings/notification-parameters.json','release/notification-checkpoint.cjs'])fs.copyFileSync(path.join(__dirname,'..',name),path.join(dir,name));
  const checkpoint=appendCheckpoint(emptyCheckpoint(source),[record(1,16),record(2,15)],source);
  fs.writeFileSync(path.join(dir,'release/notification-history-bundle.json'),JSON.stringify({[source.repo]:checkpoint}));
  const child=spawnSync(process.execPath,['-e',`const {createNotificationHistory}=require('./settings/notification-history');const history=createNotificationHistory({cachePath:null,fetchImpl:async()=>{throw Error('offline')}});(async()=>{history.read({'guard.patrol_reminder_minutes':15});await history.settle();console.log(JSON.stringify(history.read({'guard.patrol_reminder_minutes':15})));})();`],{cwd:dir,encoding:'utf8',timeout:5000});
  assert.equal(child.status,0,child.stderr);const result=JSON.parse(child.stdout);assert.equal(result.parameters[id].release_reference.status_id,2);assert.equal(result.parameters[id].events.length,3);assert.equal(result.verification.status,'unavailable');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
