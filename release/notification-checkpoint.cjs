// Public release metadata only. Never imports the application, DB or providers.
const crypto = require('node:crypto');
const BRANCH = 'meta/notification-history';
const sources = [
  { repo: 'Noctua76/noctua-panic-backend', environment: 'surprising-possibility / production', seedId: 8151757035,
    seedSha: 'bfa3b43759afc3baf9dd4cfb0a7cd9340fdb7828', seedAt: '2026-11-29T21:33:18Z', path: 'settings/notification-parameters.json', seed: {
      'guard.patrol_reminders': { value: true, behavior_revision: 'backend-patrol-push-v1' },
      'guard.patrol_reminder_minutes': { value: 15, behavior_revision: 'minutes-before-schedule' },
      'guard.patrol_scan_open_minutes': { value: 5, behavior_revision: 'minutes-before-schedule' } } },
  { repo: 'Noctua76/aegis-link-dashboard', environment: 'github-pages', seedId: 8151963720,
    seedSha: '06bf370323e3309d644cf2b87ee3c8c264b63970', seedAt: '2026-11-29T21:50:21Z', path: 'src/config/notification-parameters.json', seed: {
      'dashboard.in_app_alerts': { value: true, behavior_revision: 'authenticated-polling-v1' },
      'dashboard.desktop_notifications': { value: false, behavior_revision: 'not-implemented' },
      'dashboard.sound_alerts': { value: false, behavior_revision: 'not-implemented' } } },
];
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ordered = receipts => [...receipts].sort((a,b) => Date.parse(a.at)-Date.parse(b.at) || a.id-b.id);
function receipt(data, source) {
  if (!data || !Number.isSafeInteger(data.id) || data.id <= 0 || !Number.isSafeInteger(data.deployment_id) || data.deployment_id <= 0 ||
    !/^[a-f0-9]{40}$/.test(data.sha || '') || !Number.isFinite(Date.parse(data.at)) || Date.parse(data.at) <= Date.parse(source.seedAt) ||
    data.environment !== source.environment || data.snapshot?.version !== 1 ||
    Object.keys(data.snapshot.parameters || {}).sort().join() !== Object.keys(source.seed).sort().join()) throw Error('INVALID_CHECKPOINT');
  const parameters = {};
  for (const id of Object.keys(source.seed)) {
    const p = data.snapshot.parameters[id];
    if (typeof p?.value !== typeof source.seed[id].value || typeof p.behavior_revision !== 'string' || !/^[a-z0-9-]{1,80}$/.test(p.behavior_revision) ||
      (typeof p.value === 'number' && (!Number.isInteger(p.value) || p.value < 0 || p.value > 1440))) throw Error('INVALID_CHECKPOINT');
    parameters[id] = { value:p.value, behavior_revision:p.behavior_revision };
  }
  const actor = Number.isSafeInteger(data.status_actor_id) && data.status_actor_id > 0 && /^[a-zA-Z0-9][a-zA-Z0-9\[\]-]{0,80}$/.test(data.status_actor_login || '');
  return { id:data.id, deployment_id:data.deployment_id, sha:data.sha, at:data.at, environment:source.environment,
    status_actor_id:actor ? data.status_actor_id : null, status_actor_login:actor ? data.status_actor_login : null, snapshot:{version:1,parameters} };
}
function seal(source, receipts, reconciliation = null) {
  const data = { version:2, source_repository:source.repo, seed_sha:source.seedSha, receipts:ordered(receipts), reconciliation };
  return { ...data, digest:hash(data) };
}
const emptyCheckpoint = source => seal(source, []);
function validateCheckpoint(data, source) {
  if (data?.version !== 2 || data.source_repository !== source.repo || data.seed_sha !== source.seedSha || !Array.isArray(data.receipts)) throw Error('INVALID_CHECKPOINT');
  const records = data.receipts.map(r => receipt(r, source));
  if (new Set(records.map(r=>r.id)).size !== records.length) throw Error('INVALID_CHECKPOINT');
  const scan = data.reconciliation;
  if (scan !== null && (!scan || !Number.isFinite(Date.parse(scan.completed_at)) || !Number.isSafeInteger(scan.deployment_count) || scan.deployment_count < 0)) throw Error('INVALID_CHECKPOINT');
  const result = seal(source, records, scan);
  if (result.digest !== data.digest) throw Error('INVALID_CHECKPOINT');
  return result;
}
function extendsCheckpoint(next, previous) {
  const map = new Map(next.receipts.map(r=>[r.id,hash(r)]));
  return previous.receipts.every(r=>map.get(r.id) === hash(r));
}
function appendCheckpoint(previous, records, source, reconciliation = previous.reconciliation) {
  validateCheckpoint(previous, source);
  const map = new Map(previous.receipts.map(r=>[r.id,r]));
  for (const raw of records) {
    const r = receipt(raw,source);
    if (map.has(r.id) && hash(map.get(r.id)) !== hash(r)) throw Error('CONFLICTING_RECEIPT');
    map.set(r.id,r);
  }
  return seal(source,[...map.values()],reconciliation);
}
function createApi({ token, fetchImpl=fetch, signal, repo }) {
  return async function api(path, method='GET', body) {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/${path}`, {method,redirect:'error',signal,
      headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${token}`,'User-Agent':'Aegis-Notification-Checkpoint','X-GitHub-Api-Version':'2022-11-28'},
      ...(body ? {body:JSON.stringify(body)} : {})});
    if (!response.ok) { const e=Error(`GITHUB_HTTP_${response.status}`);e.status=response.status;throw e; }
    const text=await response.text();if(text.length>16000000)throw Error('METADATA_TOO_LARGE');return JSON.parse(text);
  };
}
async function snapshotFor(api, source, deployment) {
  if (deployment.sha === source.seedSha) return {version:1,parameters:source.seed};
  const file=await api(`contents/${source.path}?ref=${deployment.sha}`);
  if (file.encoding!=='base64' || typeof file.content!=='string' || file.content.length>16000) throw Error('SNAPSHOT_UNAVAILABLE');
  return JSON.parse(Buffer.from(file.content,'base64').toString('utf8'));
}
async function collect(api,source,event,fullScan) {
  const result=[],snapshots=new Map();let deploymentCount=0;
  async function add(deployment,statuses) {
    if (deployment.environment!==source.environment) return;
    if (!Number.isSafeInteger(deployment.id) || deployment.id<=0 || !/^[a-f0-9]{40}$/.test(deployment.sha || '')) throw Error('INVALID_DEPLOYMENT');
    for (const status of statuses) {
      if(status.state!=='success' || Date.parse(status.created_at)<=Date.parse(source.seedAt))continue;
      if(!snapshots.has(deployment.sha))snapshots.set(deployment.sha,await snapshotFor(api,source,deployment));
      result.push(receipt({id:status.id,deployment_id:deployment.id,sha:deployment.sha,at:status.created_at,environment:deployment.environment,
        status_actor_id:status.creator?.id,status_actor_login:status.creator?.login,snapshot:snapshots.get(deployment.sha)},source));
    }
  }
  if(event.deployment && event.deployment_status) await add(event.deployment,[event.deployment_status]);
  if(fullScan) {
    // No fixed deployment-count window. A deadline aborts without publishing a partial scan.
    for(let page=1;;page++) {
      const deployments=await api(`deployments?environment=${encodeURIComponent(source.environment)}&per_page=100&page=${page}`);
      if(!Array.isArray(deployments))throw Error('INVALID_DEPLOYMENTS');
      for(const deployment of deployments) {
        if (!Number.isSafeInteger(deployment.id) || deployment.id<=0) throw Error('INVALID_DEPLOYMENT');
        deploymentCount++;
        for(let statusPage=1;;statusPage++) {
          const statuses=await api(`deployments/${deployment.id}/statuses?per_page=100&page=${statusPage}`);
          if(!Array.isArray(statuses))throw Error('INVALID_STATUSES');
          await add(deployment,statuses);
          if(statuses.length<100)break;
        }
      }
      if(deployments.length<100)break;
    }
  }
  return {records:result,reconciliation:fullScan?{completed_at:new Date().toISOString(),deployment_count:deploymentCount}:undefined};
}
async function publish(api,source,records,reconciliation) {
  for(let attempt=0;attempt<8;attempt++) {
    let ref=null,previous=emptyCheckpoint(source);
    try {ref=await api(`git/ref/heads/${BRANCH}`);}catch(e){if(e.status!==404)throw e;}
    if(ref) {
      const file=await api(`contents/checkpoint.json?ref=${ref.object.sha}`);
      previous=validateCheckpoint(JSON.parse(Buffer.from(file.content,'base64').toString('utf8')),source);
    }
    const next=appendCheckpoint(previous,records,source,reconciliation===undefined?previous.reconciliation:reconciliation);
    if(next.digest===previous.digest && ref)return {status:'unchanged',digest:next.digest};
    const tree=await api('git/trees','POST',{tree:[{path:'checkpoint.json',mode:'100644',type:'blob',content:JSON.stringify(next,null,2)+'\n'}]});
    const commit=await api('git/commits','POST',{message:'Persist notification release receipts [skip ci]',tree:tree.sha,parents:ref?[ref.object.sha]:[]});
    try {
      if(ref)await api(`git/refs/heads/${BRANCH}`,'PATCH',{sha:commit.sha,force:false});
      else await api('git/refs','POST',{ref:`refs/heads/${BRANCH}`,sha:commit.sha});
      return {status:'checkpointed',commit:commit.sha,digest:next.digest,receipts:next.receipts.length};
    } catch(e) {if(![409,422].includes(e.status))throw e;}
  }
  throw Error('CHECKPOINT_CONCURRENT_UPDATE_RETRY_REQUIRED');
}
async function main() {
  const source=sources.find(s=>s.repo===process.env.GITHUB_REPOSITORY);
  if(!source || !process.env.GH_TOKEN)throw Error('CHECKPOINT_ENVIRONMENT_REQUIRED');
  const event=JSON.parse(require('node:fs').readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),420000);
  try {
    const api=createApi({token:process.env.GH_TOKEN,repo:source.repo,signal:controller.signal});
    const fullScan=process.env.GITHUB_EVENT_NAME!=='deployment_status';
    const {records,reconciliation}=await collect(api,source,event,fullScan);
    console.log(JSON.stringify(await publish(api,source,records,reconciliation)));
  } finally {clearTimeout(timer);}
}
module.exports={sources,BRANCH,emptyCheckpoint,validateCheckpoint,appendCheckpoint,extendsCheckpoint,collect,publish,createApi};
if(require.main===module)main().catch(e=>{console.error(`AEGIS_CHECKPOINT_STOP: ${/^[A-Z_0-9]+$/.test(e.message)?e.message:'INVALID_METADATA_OR_TRANSPORT'}`);process.exitCode=1;});
