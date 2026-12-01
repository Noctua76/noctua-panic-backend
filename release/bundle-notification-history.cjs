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
async function bundle({fetchImpl=publicBuildFetch,output=path.join(__dirname,'notification-history-bundle.json'),deadlineMs=60000}={}) {
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),deadlineMs),checkpoints={};
 try {
  for(const source of sources) {
   let loaded=false,missing=0;const diagnostics=[];
   for(const url of [`https://raw.githubusercontent.com/${source.repo}/meta/notification-history/checkpoint.json`,`https://api.github.com/repos/${source.repo}/contents/checkpoint.json?ref=meta%2Fnotification-history`]) {
    try {
     const response=await fetchImpl(url,{method:'GET',redirect:'error',signal:controller.signal,headers:{Accept:'application/vnd.github.raw+json','User-Agent':'Aegis-Notification-Checkpoint-Build'}});
     diagnostics.push({transport:url.includes('raw.githubusercontent')?'raw':'rest',http_status:response.status});
     if(response.status===404){missing++;continue;}
     if(!response.ok)continue;
     const text=await response.text();if(text.length>8000000)throw Error('CHECKPOINT_TOO_LARGE');
     checkpoints[source.repo]=validateCheckpoint(JSON.parse(text),source);loaded=true;break;
    } catch(error) { diagnostics.push({transport:url.includes('raw.githubusercontent')?'raw':'rest',error:/^[A-Z_0-9]+$/.test(error.cause?.code||error.message)?(error.cause?.code||error.message):'TRANSPORT_OR_INVALID_CHECKPOINT'});if(controller.signal.aborted)break; }
   }
   // Both endpoints must explicitly confirm that the first metadata ref has not
   // yet been initialized. A timeout/quota/malformed response is NOT an empty history.
   if(!loaded && missing===2)checkpoints[source.repo]=emptyCheckpoint(source);
   else if(!loaded){const error=Error('CHECKPOINT_BUNDLE_UNAVAILABLE');error.diagnostics={source_repository:source.repo,transports:diagnostics};throw error;}
  }
  fs.writeFileSync(output,JSON.stringify(checkpoints,null,2)+'\n',{mode:0o600});
  return checkpoints;
 }finally{clearTimeout(timer);}
}
module.exports={bundle,publicBuildFetch};
if(require.main===module)bundle().then(()=>console.log('PUBLIC_NOTIFICATION_CHECKPOINT_BUNDLED')).catch(error=>{console.error('AEGIS_STOP: CHECKPOINT_BUNDLE_UNAVAILABLE');if(error.diagnostics)console.error(JSON.stringify(error.diagnostics));process.exitCode=1;});
