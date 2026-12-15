'use strict';
const crypto=require('node:crypto');
const {admin,integer,uuid,fail}=require('./contract');

const SOURCE=`FROM shift_report_video_captures v
 JOIN sites s ON s.id=v.site_id AND s.company_id=v.company_id
 JOIN guards g ON g.id=v.guard_id
 JOIN guard_sessions gs ON gs.id=v.session_id AND gs.guard_id=v.guard_id AND gs.site_id=v.site_id
 LEFT JOIN guard_shift_reports r ON r.id=v.report_id AND r.company_id=v.company_id
 LEFT JOIN users u ON u.id=v.first_viewed_by
 WHERE v.company_id=$1 AND v.mode='LIVE' AND v.inbox_open AND s.status<>'archived'
 AND (r.id IS NULL OR r.status<>'ACKNOWLEDGED')
 AND (v.live_confirmed_at IS NOT NULL OR (v.retention_version=1 AND v.report_id IS NOT NULL))`;
// Every page is bounded and reads ONLY pending captures, not all video/audit history.
// Repeated snapshots deliberately recover missed hints, late commits and restarted servers.
async function inbox(auth,after){
 const company=admin(auth,'live'),p=await this.policy(company);
 if(!p.enabled||!p.live_enabled)return{enabled:false,captures:[],next:null};
 const cursor=after?uuid(after):'00000000-0000-0000-0000-000000000000';
 const rows=(await this.pool.query(`SELECT v.*,s.name site_name,g.full_name guard_name,r.status report_status,
 r.acknowledged_at,r.acknowledged_by_admin_id,u.full_name first_viewed_by_name,
 to_char(gs.scheduled_shift_start,'YYYY-MM-DD"T"HH24:MI:SS') shift_start,
 to_char(gs.scheduled_shift_end,'YYYY-MM-DD"T"HH24:MI:SS') shift_end ${SOURCE} AND v.id>$2 ORDER BY v.id LIMIT 51`,[company,cursor])).rows;
 const page=rows.slice(0,50);
 return{enabled:true,captures:page.map(c=>({...this.present(c),site_name:c.site_name,guard_name:c.guard_name,shift_start:c.shift_start,shift_end:c.shift_end,report_status:c.report_status,first_viewed_by_name:c.first_viewed_by_name})),next:rows.length>50?page.at(-1).id:null};
}
async function firstView(auth,leaseId,body){
 const company=admin(auth,'live');
 const l=(await this.pool.query(`SELECT * FROM shift_report_video_leases WHERE id=$1 AND company_id=$2 AND user_id=$3 AND admin_session_id=$4 AND authorization_version=$5 AND closed_at IS NULL AND expires_at>now()`,[uuid(leaseId),company,auth.user_id,auth.session_id,auth.authorization_version||1])).rows[0];
 if(!l)fail('VIDEO_LEASE_EXPIRED',401);
 const receipt=typeof body.receipt==='string'?crypto.createHash('sha256').update(body.receipt).digest('hex'):'';
 if(!l.receipt_hash||receipt!==l.receipt_hash||!Number.isSafeInteger(body.frames_decoded)||body.frames_decoded<1||body.frame_presented!==true||typeof body.track_sid!=='string')fail('VIDEO_FRAME_RECEIPT_INVALID');
 const c=await this.liveSource(this.pool,l.capture_id,company);
 if(l.live_room_id!==c.live_room_id)fail('VIDEO_LEASE_EXPIRED',401);
 if(!await this.liveFactory().viewerReceiving(c,'viewer-'+l.id,body.track_sid))fail('VIDEO_FRAME_SOURCE_UNCONFIRMED',409);
 return this.tx(async db=>{
  // Recheck the lease after provider I/O; no row lock is held during external calls.
  const valid=(await db.query('SELECT id FROM shift_report_video_leases WHERE id=$1 AND closed_at IS NULL AND expires_at>now() AND live_room_id=$2 FOR UPDATE',[l.id,c.live_room_id])).rowCount;
  if(!valid)fail('VIDEO_LEASE_EXPIRED',401);
  const n=(await db.query(`UPDATE shift_report_video_captures SET first_viewed_at=clock_timestamp(),first_viewed_by=$2,first_viewed_lease=$3 WHERE id=$1 AND first_viewed_at IS NULL AND live_room_id=$4 RETURNING *`,[c.id,auth.user_id,l.id,c.live_room_id])).rows[0];
  if(n)await this.audit(db,c,'FIRST_LIVE_VIEW','ADMIN',auth.user_id,'first');
  const result=n||(await db.query('SELECT * FROM shift_report_video_captures WHERE id=$1 AND company_id=$2',[c.id,company])).rows[0];
  return{capture:this.present(result)};
 });
}
async function metadataAll(auth,reportId){
 const company=admin(auth,'playback'),id=integer(reportId,1,Number.MAX_SAFE_INTEGER);
 return(await this.pool.query("SELECT * FROM shift_report_video_captures WHERE report_id=$1 AND company_id=$2 ORDER BY COALESCE(recording_started_at,stopped_at,started_at),id",[id,company])).rows.map(c=>this.present(c));
}
async function playback(auth,reportId,captureId,download=false){
 const company=admin(auth,'playback'),id=integer(reportId,1,Number.MAX_SAFE_INTEGER);
 const c=(await this.pool.query(`SELECT * FROM shift_report_video_captures WHERE report_id=$1 AND company_id=$2 ${captureId?'AND id=$3':''} ORDER BY COALESCE(recording_started_at,stopped_at,started_at),id LIMIT 1`,[id,company,...(captureId?[uuid(captureId)]:[])])).rows[0];
 if(!c)fail('VIDEO_NOT_FOUND',404);
 const valid=()=>{if(new Date(c.expires_at)<=new Date()||c.storage_state==='EXPIRED'||c.physically_deleted_at)fail('VIDEO_EXPIRED',410);if(c.storage_state!=='READY')fail('VIDEO_PENDING',409);};
 valid();const data=await this.storageFactory().download(c.storage_path,c.max_bytes);valid();
 if(crypto.createHash('sha256').update(data).digest('hex')!==c.file_sha256)fail('VIDEO_INTEGRITY_FAILURE',503);
 await this.audit(this.pool,c,download?'VIDEO_DOWNLOAD':'VIDEO_PLAYBACK','ADMIN',auth.user_id,crypto.randomUUID());valid();
 return{data,mime:c.mime_type,id:c.id};
}
async function cleanupExpired(){
 if(this.cleanupWorking)return;this.cleanupWorking=true;
 try{for(let n=0;n<2;n++){
  const claim=crypto.randomUUID();
  const c=await this.tx(async db=>(await db.query(`UPDATE shift_report_video_captures SET cleanup_claim=$1,cleanup_claim_until=now()+interval '90 seconds',cleanup_attempts=cleanup_attempts+1 WHERE id IN
   (SELECT id FROM shift_report_video_captures WHERE NOT deletion_hold AND physically_deleted_at IS NULL AND cleanup_due_at<=now() AND (cleanup_retry_at IS NULL OR cleanup_retry_at<=now()) AND (cleanup_claim_until IS NULL OR cleanup_claim_until<=now()) ORDER BY cleanup_due_at,id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`,[claim])).rows[0]);
  if(!c)break;
  try{
   const store=this.storageFactory();await store.remove(c.storage_path,c.upload_url);
   if(await store.info(c.storage_path)!==null)fail('VIDEO_DELETE_UNCONFIRMED',503);
   await this.tx(async db=>{
    const changed=await db.query(`UPDATE shift_report_video_captures SET storage_state='EXPIRED',expired_at=COALESCE(expired_at,now()),physically_deleted_at=clock_timestamp(),upload_url=NULL,cleanup_claim=NULL,cleanup_claim_until=NULL,cleanup_retry_at=NULL WHERE id=$1 AND cleanup_claim=$2 AND NOT deletion_hold RETURNING id`,[c.id,claim]);
    if(changed.rowCount)await this.audit(db,c,'VIDEO_EXPIRED','SYSTEM',null,c.id);
   });
  }catch{
   await this.tx(async db=>{await db.query("UPDATE shift_report_video_captures SET cleanup_claim=NULL,cleanup_claim_until=NULL,cleanup_retry_at=now()+interval '60 seconds' WHERE id=$1 AND cleanup_claim=$2",[c.id,claim]);await this.audit(db,c,'DELETE_RETRY','SYSTEM',null,String(c.cleanup_attempts));});
   this.logger.error('SHIFT_VIDEO_STORAGE_CLEANUP_RETRY');
  }
 }}catch{this.logger.error('SHIFT_VIDEO_RETENTION_RECOVERABLE_FAILURE');}finally{this.cleanupWorking=false;}
}
function installLifecycle(Service){Object.assign(Service.prototype,{async metadata(auth,id){return(await metadataAll.call(this,auth,id))[0]||null;},inbox,firstView,metadataAll,playback,cleanupExpired});}
module.exports={installLifecycle,SOURCE};
