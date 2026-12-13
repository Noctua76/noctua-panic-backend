/* Internal, read-only readiness. No room, capture, token or upload is created. */
'use strict';
const {Pool}=require('pg');
const {runtimeDatabaseOptions}=require('../security/database-tls');
const {createLiveKitProvider}=require('../reports/video/livekit');
const {createSupabaseShiftVideoStorage}=require('../storage/supabase-storage');
const {Keyring}=require('../questionnaire/crypto');
const {execFileSync}=require('node:child_process');
(async()=>{
 const result={migration:false,privateStorage:false,livekit:false,keyCustody:false,mediaValidator:false,productionMutations:false};
 const pool=new Pool({...runtimeDatabaseOptions(),max:1,connectionTimeoutMillis:3000,query_timeout:5000});
 try{
  const c=await pool.connect();try{await c.query('BEGIN READ ONLY');result.migration=(await c.query("SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE name='2026-12-13-shift-report-video.sql') AS ok")).rows[0].ok;await c.query('COMMIT');}finally{c.release();}
  await createSupabaseShiftVideoStorage().assertReady();result.privateStorage=true;
  await createLiveKitProvider().readiness();result.livekit=true;
  const keys=Keyring.fromEnvironment(process.env);const envelope=keys.seal('readiness','shift-video-readiness',{}, {synthetic:true});result.keyCustody=keys.open('readiness','shift-video-readiness',{},envelope).synthetic===true;
  execFileSync(process.env.FFPROBE_PATH||'ffprobe',['-version'],{timeout:5000,stdio:'ignore'});result.mediaValidator=true;
 }catch(e){result.safeErrorCode=/^VIDEO_[A-Z_]+$/.test(e.code||'')?e.code:'VIDEO_READINESS_INCOMPLETE';process.exitCode=2;}
 finally{await pool.end();if(!['migration','privateStorage','livekit','keyCustody','mediaValidator'].every(check=>result[check]===true)){process.exitCode=2;result.safeErrorCode||='VIDEO_READINESS_INCOMPLETE';}console.log(JSON.stringify(result));}
})().catch(()=>{console.log(JSON.stringify({safeErrorCode:'VIDEO_READINESS_INCOMPLETE',productionMutations:false}));process.exitCode=2;});
