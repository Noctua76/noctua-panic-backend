// Build-time public checkpoint copy: a fresh container starts with durable
// release evidence even while both GitHub transports are temporarily unavailable.
const fs=require('node:fs'),path=require('node:path');
const {sources,emptyCheckpoint,validateCheckpoint}=require('./notification-checkpoint.cjs');
// Node 20 fetch does not honor HTTPS_PROXY. curl uses the build environment's
// standard proxy/trust settings without disabling certificate or hostname checks.
async function publicBuildFetch(url,{signal,headers}) {
 const {execFile}=require('node:child_process');
 const args=['--silent','--show-error','--proto','=https','--max-redirs','0','--connect-timeout','5','--max-time','15',
   '--header',`Accept: ${headers.Accept}`,'--user-agent',headers['User-Agent'],'--write-out','\\n%{http_code}','--url',url];
 const stdout=await new Promise((resolve,reject)=>execFile('curl',args,{signal,timeout:16000,maxBuffer:8100000,encoding:'utf8'},(error,out)=>{
   if(error){const safe=Error(`CURL_EXIT_${Number.isInteger(error.code)?error.code:'TRANSPORT'}`);reject(safe);}else resolve(out);
 }));
 const split=stdout.lastIndexOf('\n'),status=Number(stdout.slice(split+1));
 if(split<0 || !Number.isInteger(status) || status<100 || status>599)throw Error('INVALID_TRANSPORT_RESPONSE');
 return {ok:status>=200&&status<300,status,text:async()=>stdout.slice(0,split)};
}
function atomicJson(file, data) {
 const temp=`${file}.${process.pid}.${require('node:crypto').randomBytes(6).toString('hex')}.tmp`;
 try {
  const fd=fs.openSync(temp,'wx',0o600);
  try {fs.writeFileSync(fd,JSON.stringify(data,null,2)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fs.renameSync(temp,file);
 }finally{try{fs.unlinkSync(temp);}catch{/* No partial checkpoint. */}}
}
function mergeVerified(previous, candidate, source) {
 const {appendCheckpoint}=require('./notification-checkpoint.cjs');
 const reconciliation=Date.parse(candidate.reconciliation?.completed_at)>Date.parse(previous.reconciliation?.completed_at||0)
   ? candidate.reconciliation : previous.reconciliation;
 return appendCheckpoint(previous,candidate.receipts,source,reconciliation);
}
async function bundle({fetchImpl=publicBuildFetch,output=path.join(__dirname,'notification-history-bundle.json'),
 localPaths=[path.join(require('node:os').tmpdir(),'aegis-notification-history-v2.json')],
 verificationOutput=output.replace(/\.json$/,'')+'.verification.json',deadlineMs=60000}={}) {
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),deadlineMs),checkpoints={},verification={};
 try {
  // Validate local evidence before any network request; invalid files do not become facts.
  const locals=[];
  for(const file of [...new Set([output,...localPaths])]) {
   try {if(fs.statSync(file).size<=16000000){const local=JSON.parse(fs.readFileSync(file,'utf8'));if(local&&typeof local==='object'&&!Array.isArray(local))locals.push(local);}}catch{/* Absent/corrupt local file. */}
  }
  for(const source of sources) {
   let selected=emptyCheckpoint(source),origin='accepted_baseline',loaded=false;const diagnostics=[];
   for(const local of locals) {
    if(!local[source.repo])continue;
    try {selected=mergeVerified(selected,validateCheckpoint(local[source.repo],source),source);origin='verified_local_or_bundled';}
    catch{diagnostics.push({transport:'local',error:'INVALID_OR_CONFLICTING_CHECKPOINT'});}
   }
   for(const url of [`https://raw.githubusercontent.com/${source.repo}/meta/notification-history/checkpoint.json`,`https://api.github.com/repos/${source.repo}/contents/checkpoint.json?ref=meta%2Fnotification-history`]) {
    if(controller.signal.aborted){diagnostics.push({transport:'remote',error:'DEADLINE_EXCEEDED'});break;}
    try {
     const response=await fetchImpl(url,{method:'GET',redirect:'error',signal:controller.signal,headers:{Accept:'application/vnd.github.raw+json','User-Agent':'Aegis-Notification-Checkpoint-Build'}});
     diagnostics.push({transport:url.includes('raw.githubusercontent')?'raw':'rest',http_status:response.status});
     if(!response.ok)continue;
     const text=await response.text();if(text.length>8000000)throw Error('CHECKPOINT_TOO_LARGE');
     const remote=validateCheckpoint(JSON.parse(text),source);
     const previousDigest=selected.digest;
     selected=mergeVerified(selected,remote,source);
     if(selected.digest!==previousDigest)origin='verified_local_and_remote';
     // A successful HTTP retrieval is distinct from complete current verification.
     loaded=require('./notification-checkpoint.cjs').extendsCheckpoint(remote,selected);
     if(loaded){origin='verified_remote';break;}
     diagnostics.push({transport:'remote',error:'OLDER_OR_INCOMPLETE_CHECKPOINT_RETAINED_HISTORY'});
    } catch(error) {diagnostics.push({transport:url.includes('raw.githubusercontent')?'raw':'rest',error:/^[A-Z_0-9]+$/.test(error.cause?.code||error.message)?(error.cause?.code||error.message):'TRANSPORT_OR_INVALID_CHECKPOINT'});}
   }
   checkpoints[source.repo]=selected;
   verification[source.repo]={status:loaded?'current':'unavailable',selected_from:origin,
    checked_at:new Date().toISOString(),checkpoint_digest:selected.digest,receipt_count:selected.receipts.length,
    diagnostics};
  }
  // Upstream errors never throw away a valid checkpoint or block the operational build.
  atomicJson(output,checkpoints);
  atomicJson(verificationOutput,verification);
  return checkpoints;
 }finally{clearTimeout(timer);}
}
module.exports={bundle,publicBuildFetch};
if(require.main===module)bundle().then(()=>{
 console.log('PUBLIC_NOTIFICATION_CHECKPOINT_BUNDLED');
 console.log(JSON.stringify({notification_history_build_verification:JSON.parse(fs.readFileSync(path.join(__dirname,'notification-history-bundle.verification.json'),'utf8'))}));
}).catch(error=>{
 // A real local filesystem/programming failure is distinct from remote unavailability.
 console.error(`AEGIS_BUNDLE_LOCAL_ERROR: ${/^[A-Z_0-9]+$/.test(error.code||'')?error.code:'INVALID_LOCAL_WRITE'}`);process.exitCode=1;
});
