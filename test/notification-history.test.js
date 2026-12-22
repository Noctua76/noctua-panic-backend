const test = require('node:test');
const assert = require('node:assert/strict');
const { SOURCES, deriveHistory, createNotificationHistory, currentNotificationValues } = require('../settings/notification-history');
const { operationalConfig } = require('../settings/operational-config');
const source = SOURCES[0], id = 'guard.patrol_reminder_minutes';
const snapshot = value => ({ version: 1, parameters: { ...source.seed, [id]: { ...source.seed[id], value } } });
const release = (n, value, extra = {}) => ({ id: n, deployment_id: n + 100, sha: String(n).padStart(40, '0'), at: `2026-11-30T00:${String(n).padStart(2,'0')}:00Z`, environment: source.environment, status_actor_id: 68434857, status_actor_login: 'railway-app[bot]', snapshot: snapshot(value), ...extra });
test('semantic ledger: baseline is not an invented change; equal releases and retries do not create events; rollback is new', () => {
  assert.equal(deriveHistory(source, [])['guard.patrol_reminders'].last_changed_at, null);
  assert.equal(deriveHistory(source, [])[id].last_changed_at,'2026-09-17T21:15:44Z');
  assert.equal(deriveHistory(source, [])[id].previous_value.value,null);
  const events = [release(1,15),release(2,16),release(3,16),release(3,16),release(4,15)];
  const p = deriveHistory(source, events)[id];
  assert.equal(p.events.length,3);assert.equal(p.events[1].previous_value.value,15);assert.equal(p.events[1].new_value.value,16);
  assert.equal(p.events[2].previous_value.value,16);assert.equal(p.current.value,15);assert.equal(p.release_reference.deployment_id,104);
  assert.notEqual(p.events[1].event_id,p.events[2].event_id);assert.equal(p.changed_by,'Railway deployment automation');assert.equal(p.status_publisher.login,'railway-app[bot]');
  assert.deepEqual(deriveHistory(source, [...events].reverse()),deriveHistory(source, events));
});
test('source semantic revision changes are distinct; unknown actor is never invented from commit/deployment authors', () => {
  const r=release(1,15,{status_actor_id:undefined,status_actor_login:undefined});r.snapshot.parameters[id].behavior_revision='revised-meaning';
  const p=deriveHistory(source,[r])[id];assert.equal(p.events.length,2);assert.equal(p.changed_by,null);assert.equal(p.actor_type,'unknown');assert.equal(p.last_changed_at,r.at);
  assert.throws(()=>deriveHistory(source,[release(1,15,{snapshot:{version:1,parameters:{}}})]));
});
test('catalog validates actual runtime timings and implementation; existing incidents and AI untouched', () => {
  const c=operationalConfig(7,{}),current=currentNotificationValues(c);
  for(const [key,p]of Object.entries(require('../settings/notification-parameters.json').parameters)) assert.equal(p.value,current[key]);
  assert.deepEqual(c.incident_rules,{activeToInProgressMinutes:2,resolvedTimelineVisibilityHours:2,defaultPanicPriority:'High',management:'protected_read_only',transitionMechanism:'guard_operational_monitor'});
  assert.equal(c.ai.model,'gpt-4.1-mini');
});
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {emptyCheckpoint,appendCheckpoint}=require('../release/notification-checkpoint.cjs');
function transport(checkpoints,fail=false) {return async(url,opts)=>{
 assert.equal(opts.method,'GET');assert.equal(opts.redirect,'error');assert.equal(opts.headers.Authorization,undefined);
 if(fail)throw Error('synthetic outage');
 const src=SOURCES.find(s=>url.includes(s.repo));return {ok:true,text:async()=>JSON.stringify(checkpoints?.[src.repo] || emptyCheckpoint(src))};
};}
test('bundled accepted history survives initial outage; freshness is separate, never a fabricated change',async()=>{
 const service=createNotificationHistory({fetchImpl:transport(null,true),cachePath:null});
 const values=currentNotificationValues(operationalConfig(7,{}));let h=service.read(values);
 assert.equal(h.parameters[id].last_changed_at,'2026-09-17T21:15:44Z');assert.equal(h.verification.status,'pending');
 await service.settle();h=service.read(values);assert.equal(h.verification.status,'unavailable');
 assert.equal(h.parameters[id].last_changed_at,'2026-09-17T21:15:44Z');assert.equal(h.parameters['guard.patrol_reminders'].last_changed_at,null);
});
test('150+ releases, redeployments and rollback survive process restart without GitHub API',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aegis-history-')),cachePath=path.join(dir,'checkpoint.json');
 try {
  const receipts=Array.from({length:155},(_,n)=>release(n+1,n===0?16:16,{at:new Date(Date.parse(source.seedAt)+(n+1)*60000).toISOString()}));
  receipts.push(release(200,15,{at:'2026-12-01T10:00:00Z',sha:source.seedSha}));
  const checkpoint=appendCheckpoint(emptyCheckpoint(source),receipts,source);
  let failed=false,clock=1;
  const service=createNotificationHistory({fetchImpl:(...args)=>transport({[source.repo]:checkpoint},failed)(...args),cachePath,now:()=>clock,ttlMs:100});
  const values=currentNotificationValues(operationalConfig(7,{}));service.read(values);await service.settle();
  const saved=service.read(values).parameters[id];assert.equal(saved.events.length,3);assert.equal(saved.release_reference.status_id,200);
  const before=fs.readFileSync(cachePath,'utf8');failed=true;clock=200;
  assert.deepEqual(service.read(values).parameters[id],saved);await service.settle();
  assert.deepEqual(service.read(values).parameters[id],saved);assert.equal(service.read(values).verification.status,'unavailable');
  assert.equal(fs.readFileSync(cachePath,'utf8'),before);
  const child=require('node:child_process').spawnSync(process.execPath,['-e',`
   const {createNotificationHistory}=require('./settings/notification-history');
   const service=createNotificationHistory({cachePath:process.argv[1],fetchImpl:async()=>{throw Error('offline')}});
   console.log(JSON.stringify(service.read({'guard.patrol_reminder_minutes':15})));service.settle();
  `,cachePath],{cwd:path.join(__dirname,'..'),encoding:'utf8',timeout:5000});
  assert.equal(child.status,0,child.stderr);assert.deepEqual(JSON.parse(child.stdout).parameters[id],saved);
  assert.equal(service.read({...values,[id]:99}).parameters[id].last_changed_at,null);
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('checkpoint regression and malformed/truncated data cannot erase last verified evidence',async()=>{
 let clock=1,body=appendCheckpoint(emptyCheckpoint(source),[release(1,16),release(2,15)],source);
 const service=createNotificationHistory({cachePath:null,ttlMs:10,now:()=>clock,fetchImpl:async url=>({ok:true,text:async()=>JSON.stringify(url.includes(source.repo)?body:emptyCheckpoint(SOURCES[1]))})});
 const values=currentNotificationValues(operationalConfig(7,{}));service.read(values);await service.settle();const known=service.read(values).parameters[id];
 for(const invalid of [emptyCheckpoint(source),{...body,digest:'wrong'},[]]){
  body=invalid;clock+=20;service.read(values);await service.settle();assert.deepEqual(service.read(values).parameters[id],known);assert.equal(service.read(values).verification.status,'unavailable');
 }
});
test('independent raw transport works without REST API; API fallback and bounded deadline retain history',async()=>{
 for(const rawFails of [false,true]){
  const calls=[];const service=createNotificationHistory({cachePath:null,fetchImpl:async url=>{calls.push(url);if(rawFails&&url.includes('raw.githubusercontent'))return {ok:false};
   return {ok:true,text:async()=>JSON.stringify(emptyCheckpoint(SOURCES.find(s=>url.includes(s.repo))))};}});
  const values=currentNotificationValues(operationalConfig(7,{}));service.read(values);await service.settle();assert.equal(service.read(values).verification.status,'current');assert.equal(calls.length,rawFails?4:2);
 }
 const service=createNotificationHistory({cachePath:null,deadlineMs:10,fetchImpl:async(_url,opts)=>new Promise((_,reject)=>{if(opts.signal.aborted)reject(Error('aborted'));else opts.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});})});
 const values=currentNotificationValues(operationalConfig(7,{}));service.read(values);await service.settle();assert.equal(service.read(values).verification.reason,'DEADLINE_EXCEEDED');assert.equal(service.read(values).parameters[id].last_changed_at,'2026-09-17T21:15:44Z');
});
test('a corrupt or unwritable process mirror is sanitized, with accepted fallback preserved',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aegis-corrupt-'));
 try {const cachePath=path.join(dir,'cache.json');fs.writeFileSync(cachePath,'invalid');const service=createNotificationHistory({cachePath,fetchImpl:transport(null,true)});
  const values=currentNotificationValues(operationalConfig(7,{}));assert.equal(service.read(values).parameters[id].last_changed_at,'2026-09-17T21:15:44Z');await service.settle();
  const failed=createNotificationHistory({cachePath:path.join(dir,'missing','cache.json'),fetchImpl:transport()});failed.read(values);await failed.settle();assert.equal(failed.read(values).verification.local_mirror,'unavailable');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('a verified human status publisher is not inferred to be the change actor',()=>{
 const p=deriveHistory(source,[release(1,16,{status_actor_id:217035723,status_actor_login:'Noctua76'})])[id];
 assert.equal(p.changed_by,null);assert.equal(p.actor_verified,false);assert.equal(p.status_publisher.login,'Noctua76');
});
