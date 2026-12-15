'use strict';
const {admin,uuid,fail}=require('./contract');
const {voiceReady}=require('./audio-integrity');
async function ownedLease(auth,id){
 const company=admin(auth,'talk');
 const l=(await this.pool.query(`SELECT * FROM shift_report_video_leases WHERE id=$1 AND company_id=$2 AND user_id=$3 AND admin_session_id=$4 AND authorization_version=$5 AND closed_at IS NULL AND expires_at>now()`,[uuid(id),company,auth.user_id,auth.session_id,auth.authorization_version||1])).rows[0];
 if(!l)fail('VIDEO_LEASE_EXPIRED',401);return l;
}
// Serialize PROVIDER commands as well as ledger changes. No row transaction is
// held during network I/O; no late old revoke can race a new grant to the same viewer.
async function floorLock(service,id,work){
 const db=await service.pool.connect();let locked=false;
 try{locked=(await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,913)) locked',['shift-video-voice:'+id])).rows[0].locked;if(!locked)fail('VIDEO_TALK_BUSY',409);return await work(db);}
 finally{let discard=false;if(locked){try{await db.query('SELECT pg_advisory_unlock(hashtextextended($1,913))',['shift-video-voice:'+id]);}catch{discard=true;}}db.release(discard);}
}
async function transaction(db,work){try{await db.query('BEGIN');await db.query("SET LOCAL lock_timeout='1500ms'; SET LOCAL statement_timeout='5s'");const out=await work();await db.query('COMMIT');return out;}catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}}
async function revoke(service,db,c){
 // A failed/ambiguous grant removes that participant/token before hand-off.
 // Confirmed active grants can revoke publishing without interrupting viewing.
 if(c.voice_grant_pending)await service.liveFactory().remove(c,'viewer-'+c.voice_lease_id);else await service.liveFactory().setTalk(c,'viewer-'+c.voice_lease_id,false);
 await transaction(db,async()=>{
  const changed=await db.query(`UPDATE shift_report_video_captures SET voice_lease_id=NULL,voice_user_id=NULL,voice_user_name=NULL,voice_until=NULL,voice_grant_pending=false,voice_cleanup_pending=false WHERE id=$1 AND voice_lease_id=$2 AND voice_cleanup_pending RETURNING id`,[c.id,c.voice_lease_id]);
  if(changed.rowCount)await service.audit(db,c,'TALK_ENDED','SYSTEM',null,c.voice_lease_id+':'+String(c.voice_until));
 });
}
async function talk(auth,id){
 const l=await ownedLease.call(this,auth,id),p=await this.policy(l.company_id);if(!p.enabled||!p.voice_enabled)fail('VIDEO_VOICE_DISABLED',403);
 return floorLock(this,l.capture_id,async db=>{
  const c=await transaction(db,async()=>{
   const c=await this.liveSource(db,l.capture_id,l.company_id,true);
   if(!voiceReady(c)||c.live_room_id!==l.live_room_id)fail('VIDEO_VOICE_DISABLED',403);
   const lease=(await db.query('SELECT id FROM shift_report_video_leases WHERE id=$1 AND closed_at IS NULL AND expires_at>now()',[l.id])).rowCount;if(!lease)fail('VIDEO_LEASE_EXPIRED',401);
   if(c.voice_lease_id){if(c.voice_lease_id===l.id&&!c.voice_cleanup_pending&&!c.voice_grant_pending&&new Date(c.voice_until)>new Date())return c;fail('VIDEO_TALK_BUSY',409);}
   const name=(await db.query('SELECT full_name FROM users WHERE id=$1',[auth.user_id])).rows[0]?.full_name;
   return(await db.query(`UPDATE shift_report_video_captures SET voice_lease_id=$2,voice_user_id=$3,voice_user_name=$4,voice_until=now()+interval '15 seconds',voice_cleanup_pending=false,voice_grant_pending=true WHERE id=$1 RETURNING *`,[c.id,l.id,auth.user_id,name||'Authorized administrator'])).rows[0];
  });
  if(!c.voice_grant_pending)return{talking:true,lease_seconds:15};
  try{
   await this.liveFactory().setTalk(c,'viewer-'+l.id,true);
   const changed=await db.query(`UPDATE shift_report_video_captures SET voice_grant_pending=false WHERE id=$1 AND voice_lease_id=$2 AND voice_until>now() AND NOT voice_cleanup_pending AND live_room_id=$3 AND recording_state='RECORDING' AND connection_state='CONNECTED' AND voice_recording_ready AND last_heartbeat_at>now()-interval '15 seconds' AND EXISTS(SELECT 1 FROM shift_report_video_leases l JOIN users u ON u.id=l.user_id JOIN admin_sessions a ON a.id=l.admin_session_id WHERE l.id=$2 AND l.closed_at IS NULL AND l.expires_at>now() AND u.status='active' AND u.authorization_version=l.authorization_version AND a.is_active) AND EXISTS(SELECT 1 FROM shift_report_video_policies p WHERE p.company_id=shift_report_video_captures.company_id AND p.enabled AND p.live_enabled AND p.voice_enabled) RETURNING id`,[c.id,l.id,l.live_room_id]);
   if(!changed.rowCount)fail('VIDEO_TALK_EXPIRED',409);
   await this.audit(db,c,'TALK_GRANTED','ADMIN',auth.user_id,l.id+':'+c.voice_until.toISOString());return{talking:true,lease_seconds:15};
  }catch{
   const pending=(await db.query('UPDATE shift_report_video_captures SET voice_cleanup_pending=true,voice_until=now() WHERE id=$1 AND voice_lease_id=$2 RETURNING *',[c.id,l.id])).rows[0];
   if(pending)await revoke(this,db,pending).catch(()=>{});fail('VIDEO_TALK_UNAVAILABLE',503);
  }
 });
}
async function releaseTalk(auth,id){
 const company=admin(auth,'live');
 const l=(await this.pool.query('SELECT * FROM shift_report_video_leases WHERE id=$1 AND company_id=$2 AND user_id=$3 AND admin_session_id=$4',[uuid(id),company,auth.user_id,auth.session_id])).rows[0];if(!l)fail('VIDEO_NOT_FOUND',404);
 return floorLock(this,l.capture_id,async db=>{
  const c=(await db.query('UPDATE shift_report_video_captures SET voice_cleanup_pending=true,voice_until=now() WHERE id=$1 AND voice_lease_id=$2 RETURNING *',[l.capture_id,l.id])).rows[0];if(c)await revoke(this,db,c);return{talking:false};
 });
}
const NEEDS_REVOKE=`v.voice_lease_id IS NOT NULL AND (v.voice_cleanup_pending OR v.voice_until<=now() OR v.recording_state<>'RECORDING' OR v.connection_state<>'CONNECTED' OR NOT v.voice_recording_ready OR v.last_heartbeat_at<=now()-interval '15 seconds' OR l.closed_at IS NOT NULL OR l.expires_at<=now() OR l.live_room_id<>v.live_room_id
 OR NOT EXISTS(SELECT 1 FROM shift_report_video_policies p WHERE p.company_id=v.company_id AND p.enabled AND p.live_enabled AND p.voice_enabled)
 OR NOT EXISTS(SELECT 1 FROM users u LEFT JOIN user_dashboard_roles ur ON ur.user_id=u.id LEFT JOIN dashboard_roles r ON r.id=ur.role_id WHERE u.id=l.user_id AND u.status='active' AND u.access_mode='standard' AND u.authorization_version=l.authorization_version AND (COALESCE(r.code,u.role)='system_owner' OR EXISTS(SELECT 1 FROM dashboard_role_permissions rp JOIN dashboard_permissions dp ON dp.id=rp.permission_id WHERE rp.role_id=r.id AND r.is_active AND dp.code='shift_reports.live_talk'))))`;
async function revokeCaptureTalk(id){
 return floorLock(this,id,async db=>{
  const c=(await db.query(`SELECT v.* FROM shift_report_video_captures v LEFT JOIN shift_report_video_leases l ON l.id=v.voice_lease_id WHERE v.id=$1 AND ${NEEDS_REVOKE}`,[id])).rows[0];if(!c)return;
  await db.query('UPDATE shift_report_video_captures SET voice_cleanup_pending=true WHERE id=$1',[c.id]);await revoke(this,db,c);
 });
}
async function cleanupTalk(){
 const rows=(await this.pool.query(`SELECT v.id FROM shift_report_video_captures v LEFT JOIN shift_report_video_leases l ON l.id=v.voice_lease_id WHERE ${NEEDS_REVOKE} ORDER BY v.voice_until LIMIT 20`)).rows;
 for(const row of rows)try{await this.revokeCaptureTalk(row.id);}catch(e){if(e.code!=='VIDEO_TALK_BUSY')this.logger.error('SHIFT_VIDEO_VOICE_REVOKE_RETRY');}
}
function installVoice(Service){
 const renew=Service.prototype.renew,close=Service.prototype.closeLease,tick=Service.prototype.tick;
 Object.assign(Service.prototype,{talk,releaseTalk,cleanupTalk,revokeCaptureTalk,
  async renew(auth,id){const result=await renew.call(this,auth,id);try{admin(auth,'talk');}catch{await this.releaseTalk(auth,id).catch(()=>{});return{...result,talk_owned:false};}const floor=await this.pool.query("UPDATE shift_report_video_captures SET voice_until=now()+interval '15 seconds' WHERE voice_lease_id=$1 AND NOT voice_cleanup_pending AND NOT voice_grant_pending AND voice_until>now() AND recording_state='RECORDING' AND connection_state='CONNECTED' AND voice_recording_ready AND last_heartbeat_at>now()-interval '15 seconds' AND EXISTS(SELECT 1 FROM shift_report_video_policies p WHERE p.company_id=shift_report_video_captures.company_id AND p.enabled AND p.live_enabled AND p.voice_enabled) RETURNING id",[id]);return{...result,talk_owned:floor.rowCount===1};},
  async closeLease(auth,id){await this.releaseTalk(auth,id).catch(()=>{});return close.call(this,auth,id);},
  async tick(){await tick.call(this);if(this.talkWorking)return;this.talkWorking=true;try{await this.cleanupTalk();}catch{this.logger.error('SHIFT_VIDEO_VOICE_MONITOR_RETRY');}finally{this.talkWorking=false;}}
 });
}
module.exports={installVoice};
