// Build-time public checkpoint copy: a fresh container starts with durable
// release evidence even while both GitHub transports are temporarily unavailable.
const fs=require('node:fs'),path=require('node:path');
const {sources,emptyCheckpoint,validateCheckpoint}=require('./notification-checkpoint.cjs');
async function bundle({fetchImpl=fetch,output=path.join(__dirname,'notification-history-bundle.json'),deadlineMs=60000}={}) {
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),deadlineMs),checkpoints={};
 try {
  for(const source of sources) {
   let loaded=false,missing=0;
   for(const url of [`https://raw.githubusercontent.com/${source.repo}/meta/notification-history/checkpoint.json`,`https://api.github.com/repos/${source.repo}/contents/checkpoint.json?ref=meta%2Fnotification-history`]) {
    try {
     const response=await fetchImpl(url,{method:'GET',redirect:'error',signal:controller.signal,headers:{Accept:'application/vnd.github.raw+json','User-Agent':'Aegis-Notification-Checkpoint-Build'}});
     if(response.status===404){missing++;continue;}
     if(!response.ok)continue;
     const text=await response.text();if(text.length>8000000)throw Error('CHECKPOINT_TOO_LARGE');
     checkpoints[source.repo]=validateCheckpoint(JSON.parse(text),source);loaded=true;break;
    } catch { if(controller.signal.aborted)break; }
   }
   // Both endpoints must explicitly confirm that the first metadata ref has not
   // yet been initialized. A timeout/quota/malformed response is NOT an empty history.
   if(!loaded && missing===2)checkpoints[source.repo]=emptyCheckpoint(source);
   else if(!loaded)throw Error('CHECKPOINT_BUNDLE_UNAVAILABLE');
  }
  fs.writeFileSync(output,JSON.stringify(checkpoints,null,2)+'\n',{mode:0o600});
  return checkpoints;
 }finally{clearTimeout(timer);}
}
module.exports={bundle};
if(require.main===module)bundle().then(()=>console.log('PUBLIC_NOTIFICATION_CHECKPOINT_BUNDLED')).catch(()=>{console.error('AEGIS_STOP: CHECKPOINT_BUNDLE_UNAVAILABLE');process.exitCode=1;});
