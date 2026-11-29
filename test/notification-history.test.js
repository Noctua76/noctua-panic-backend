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
  assert.deepEqual(c.incident_rules,{activeToInProgressMinutes:2,resolvedTimelineVisibilityHours:2,defaultPanicPriority:'High',management:'protected_read_only',transitionMechanism:'site_monitoring'});
  assert.equal(c.ai.model,'gpt-4.1-mini');
});
function fakeFetch(mode='ok') {
 const calls=[];
 return {calls,fetch:async(url,opts)=>{
  assert.equal(opts.method,'GET');assert.equal(opts.redirect,'error');assert.equal(opts.headers.Authorization,undefined);calls.push(url);
  assert.ok(url.startsWith('https://api.github.com/repos/Noctua76/'));
  if(mode==='network')throw Error('synthetic unavailable');
  const s=SOURCES.find(s=>url.includes(s.repo));let body;
  if(url.includes('/deployments?'))body=mode==='gap'?[]:[{id:s.seedId,sha:s.seedSha,environment:s.environment}];
  else if(url.includes('/statuses?'))body=[{id:10,state:'success',created_at:s.seedAt,creator:{id:1,login:'not-a-code-author'}}];
  else throw Error('unexpected path');
  return {ok:true,text:async()=>JSON.stringify(body)};
 }};
}
test('bounded lazy metadata fetch preserves sync config; cached redeploys, gaps and unavailable metadata fail honestly', async()=>{
 let clock=0;const f=fakeFetch();const service=createNotificationHistory({fetchImpl:f.fetch,now:()=>clock,ttlMs:100});
 const values=currentNotificationValues(operationalConfig(7,{}));assert.equal(service.read(values).status,'unavailable');await service.settle();
 let h=service.read(values);assert.equal(h.status,'available');assert.equal(h.parameters[id].last_changed_at,'2026-09-17T21:15:44Z');assert.equal(h.parameters['guard.patrol_reminders'].last_changed_at,null);assert.equal(f.calls.length,4);
 service.read(values);assert.equal(f.calls.length,4);clock=200;assert.equal(service.read(values).status,'unavailable');await service.settle();assert.equal(f.calls.length,8);
 for(const mode of ['gap','network']){const f=fakeFetch(mode),s=createNotificationHistory({fetchImpl:f.fetch});s.read(values);await s.settle();h=s.read(values);assert.equal(h.status,'unavailable');assert.equal(h.parameters[id].last_changed_at,null);}
});
test('provider detects successful value change then reactivation of the baseline as a fresh rollback', async()=>{
 const f=fakeFetch();const original=f.fetch;
 const service=createNotificationHistory({fetchImpl:async(url,opts)=>{
  const s=SOURCES.find(s=>url.includes(s.repo));let body;
  if(s===source&&url.includes('/deployments?'))body=[{id:123,sha:'a'.repeat(40),environment:s.environment},{id:s.seedId,sha:s.seedSha,environment:s.environment}];
  else if(s===source&&url.includes('/123/statuses'))body=[{id:201,state:'success',created_at:'2026-11-30T00:00:00Z',creator:{id:68434857,login:'railway-app[bot]'}}];
  else if(s===source&&url.includes('/'+s.seedId+'/statuses'))body=[{id:202,state:'success',created_at:'2026-11-30T01:00:00Z',creator:{id:68434857,login:'railway-app[bot]'}},{id:1,state:'success',created_at:s.seedAt}];
  else if(url.includes('/contents/'))body={encoding:'base64',content:Buffer.from(JSON.stringify(snapshot(16))).toString('base64')};
  else return original(url,opts);
  return {ok:true,text:async()=>JSON.stringify(body)};
 }});
 const values=currentNotificationValues(operationalConfig(7,{}));service.read(values);await service.settle();const p=service.read(values).parameters[id];
 assert.equal(p.events.length,3);assert.equal(p.current.value,15);assert.equal(p.release_reference.status_id,202);
 assert.equal(service.read({...values,[id]:99}).parameters[id].last_changed_at,null);
});

test('history unavailable, malformed metadata, deadline and missing seed fail closed; reads stay nonblocking', async () => {
  const values=currentNotificationValues(operationalConfig(7,{}));
  for (const fetchImpl of [async()=>({ok:false}), async()=>({ok:true,text:async()=>JSON.stringify([])}), async(_url,opts)=>new Promise((_,reject)=>opts.signal.addEventListener('abort',()=>reject(Error('abort')),{once:true}))]) {
    const service=createNotificationHistory({fetchImpl,deadlineMs:15});
    assert.equal(service.read(values).parameters[id].last_changed_at,null);
    await service.settle();assert.equal(service.read(values).status,'unavailable');
  }
});

test('a verified human status publisher is not inferred to be the change actor',()=>{
 const p=deriveHistory(source,[release(1,16,{status_actor_id:217035723,status_actor_login:'Noctua76'})])[id];
 assert.equal(p.changed_by,null);assert.equal(p.actor_verified,false);assert.equal(p.status_publisher.login,'Noctua76');
});
