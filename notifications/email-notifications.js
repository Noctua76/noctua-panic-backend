'use strict';
const DEFAULT_ROLES = ['company_administrator','operations_manager','supervisor'];
const TYPES = ['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT'];
const normalizeEmail = value => {
 const email=typeof value==='string'?value.trim().toLowerCase():'';
 // A single conservative mailbox; lists, display names and header injection are rejected.
 return email.length<=254 && email.split('@')[0].length<=64 && !email.startsWith('.') && !email.includes('..') && !email.includes('.@') && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(email)?email:null;
};
const RECIPIENTS_SQL=`
 SELECT u.id,u.company_id,u.role,u.email,u.secondary_email,
 EXISTS(SELECT 1 FROM notification_email_exceptions e WHERE e.company_id=$1 AND e.notification_type=$2
  AND e.revoked_at IS NULL AND e.activates_at<=NOW() AND (e.expires_at IS NULL OR e.expires_at>NOW())
  AND ((e.action='secondary_user' AND e.user_id=u.id) OR (e.action='secondary_role' AND e.role=u.role AND u.role<>'system_owner'))
  AND (u.role<>'system_owner' OR c.tenant_type='demo' OR e.expires_at IS NOT NULL)) AS secondary_enabled
 FROM users u JOIN companies c ON c.id=$1 AND c.status IN ('active','pilot')
 WHERE u.status='active' AND u.access_mode='standard' AND NULLIF(BTRIM(u.email),'') IS NOT NULL
 AND ((u.company_id=$1 AND u.role=ANY($3::text[])) OR EXISTS(
  SELECT 1 FROM notification_email_exceptions e WHERE e.company_id=$1 AND e.notification_type=$2 AND e.action='include_user' AND e.user_id=u.id
  AND e.revoked_at IS NULL AND e.activates_at<=NOW() AND (e.expires_at IS NULL OR e.expires_at>NOW())
  AND ((u.company_id=$1 AND u.role<>'system_owner') OR (u.role='system_owner' AND (c.tenant_type='demo' OR e.expires_at IS NOT NULL)))))
 AND NOT EXISTS(SELECT 1 FROM notification_email_exceptions e WHERE e.company_id=$1 AND e.notification_type=$2
  AND e.revoked_at IS NULL AND e.activates_at<=NOW() AND (e.expires_at IS NULL OR e.expires_at>NOW())
  AND ((e.action='exclude_user' AND e.user_id=u.id) OR (e.action='exclude_role' AND e.role=u.role)))
 ORDER BY u.id`;
async function resolveRecipients(db,company,type){
 if(!Number.isSafeInteger(Number(company))||Number(company)<=0||!TYPES.includes(type))throw Error('EMAIL_CONTEXT_INVALID');
 const {rows}=await db.query(RECIPIENTS_SQL,[company,type,DEFAULT_ROLES]);
 const seen=new Set(),out=[];
 for(const row of rows){const primary=normalizeEmail(row.email);if(!primary)continue;
  for(const [kind,value] of [['primary',primary],...(row.secondary_enabled?[['secondary',normalizeEmail(row.secondary_email)]]:[])]){
   if(!value||seen.has(value))continue;seen.add(value);out.push({user_id:row.id,email:value,address_kind:kind});
  }
 }
 return out;
}
const SOURCE_SQL={
 SHIFT_DELAY:`SELECT c.id company_id,c.name company_name,c.timezone,s.name site_name,s.location site_location,
   g.full_name guard_name,ss.shift_label,to_char(ss.scheduled_start,'YYYY-MM-DD HH24:MI:SS') scheduled_start,
   to_char(ss.scheduled_end,'YYYY-MM-DD HH24:MI:SS') scheduled_end,oe.id source_id,
   oe.event_status,(ss.scheduled_end>(NOW() AT TIME ZONE c.timezone) AND
    ss.scheduled_start>=COALESCE((SELECT max(ended_at) AT TIME ZONE c.timezone FROM company_inactive_intervals WHERE company_id=c.id AND ended_at IS NOT NULL),ss.scheduled_start)) still_due
   FROM operational_events oe JOIN scheduled_shifts ss ON ss.id=oe.scheduled_shift_id AND ss.site_id=oe.site_id
   JOIN sites s ON s.id=ss.site_id JOIN companies c ON c.id=s.company_id AND c.status IN ('active','pilot')
   LEFT JOIN guards g ON g.id=ss.guard_id AND g.site_id=s.id
   WHERE oe.id=$2 AND c.id=$1 AND oe.event_type='SHIFT_DELAY'`,
 TEST_ALERT:`SELECT c.id company_id,c.name company_name,c.timezone,e.id source_id,e.source,
   to_char((e.created_at AT TIME ZONE 'UTC') AT TIME ZONE c.timezone,'YYYY-MM-DD HH24:MI:SS') alert_time
   FROM alert_events e JOIN companies c ON c.id=e.company_id AND c.status IN ('active','pilot')
   WHERE e.id=$2 AND c.id=$1 AND e.event_type='test_alert' AND e.mode='test'`,
 PANIC_ALERT:`SELECT c.id company_id,c.name company_name,c.timezone,s.name site_name,s.location site_location,
   g.full_name guard_name,i.id source_id,i.incident_ref,i.status,i.priority,
   to_char((i.trigger_time AT TIME ZONE 'UTC') AT TIME ZONE c.timezone,'YYYY-MM-DD HH24:MI:SS') alert_time,
   to_char(gs.scheduled_shift_start,'YYYY-MM-DD HH24:MI:SS') scheduled_start,
   to_char(gs.scheduled_shift_end,'YYYY-MM-DD HH24:MI:SS') scheduled_end,
   i.incident_latitude,i.incident_longitude,i.incident_address
   FROM incidents i JOIN sites s ON s.id=i.site_id AND s.company_id=i.company_id
   JOIN companies c ON c.id=i.company_id AND c.status IN ('active','pilot')
   LEFT JOIN guards g ON g.id=i.guard_ref AND g.site_id=s.id
   LEFT JOIN guard_sessions gs ON gs.id=i.guard_session_id AND gs.guard_id=i.guard_ref AND gs.site_id=s.id
   WHERE i.id=$2 AND c.id=$1 AND i.ai_summary='Panic alert triggered from web app.'`
};
const clean=value=>String(value??'Unknown').replace(/[\r\n]/g,' ').slice(0,1000);
function renderMessage(type,row){
 const company=clean(row.company_name),site=clean(row.site_name),zone=clean(row.timezone);
 const at=v=>`${clean(v)} (${zone})`;
 if(type==='SHIFT_DELAY')return {subject:`[Aegis Link] Shift Delay — ${company} — ${site}`,text:[
  'AEGIS LINK — SHIFT DELAY',`Company: ${company}`,`Site: ${site}`,`Location: ${clean(row.site_location)}`,
  `Assigned Guard: ${clean(row.guard_name)}`,`Shift: ${clean(row.shift_label)}`,`Scheduled Start: ${at(row.scheduled_start)}`,
  `Scheduled End: ${at(row.scheduled_end)}`,'Delay Threshold: 15 minutes','Current status: delayed / no valid login detected',`Operational Event ID: ${row.source_id}`].join('\n')};
 if(type==='TEST_ALERT')return {subject:`[Aegis Link — TEST] Alert Test — ${company}`,text:[
  'TEST ALERT — No operational response required',`Company: ${company}`,`Source: ${clean(row.source)}`,
  `Test time: ${at(row.alert_time)}`,`Test event ID: ${row.source_id}`,`Authenticated company context: ${row.company_id}`].join('\n')};
 return {subject:`[URGENT — Aegis Link] PANIC ALERT — ${company} — ${site}`,text:[
  'PANIC ALERT — Operational response required',`Company: ${company}`,`Site: ${site}`,`Location: ${clean(row.site_location)}`,
  `Guard: ${clean(row.guard_name)}`,`Current shift: ${at(row.scheduled_start)} → ${at(row.scheduled_end)}`,
  `Alert time: ${at(row.alert_time)}`,`Incident reference: ${clean(row.incident_ref)} (${row.source_id})`,
  `Incident status: ${clean(row.status)}`,`Priority: ${clean(row.priority)}`,
  ...(row.incident_latitude!=null&&row.incident_longitude!=null?[`GPS: ${clean(row.incident_latitude)}, ${clean(row.incident_longitude)}`]:[]),
  ...(row.incident_address?[`Address: ${clean(row.incident_address)}`]:[])].join('\n')};
}
// Postmark has no idempotency key. A timeout/crash may follow acceptance: never replay an ambiguous attempt.
async function postmarkDelivery({env,fetchImpl,to,message,deliveryId}){
 if(!env.POSTMARK_SERVER_TOKEN)return {status:'failed',code:'EMAIL_NOT_CONFIGURED'};
 try{
  const response=await fetchImpl('https://api.postmarkapp.com/email',{method:'POST',signal:AbortSignal.timeout(10000),
   headers:{Accept:'application/json','Content-Type':'application/json','X-Postmark-Server-Token':env.POSTMARK_SERVER_TOKEN},
   body:JSON.stringify({From:env.SMTP_FROM||'info@eliaskalyvas.gr',To:to,Subject:message.subject,TextBody:message.text,
    MessageStream:'outbound',Metadata:{aegis_delivery_id:String(deliveryId)}})});
  const result=await response.json().catch(()=>null);
  if(response.ok&&result?.ErrorCode===0&&typeof result.MessageID==='string')return {status:'sent',messageId:result.MessageID.slice(0,100)};
  // Only an explicit provider rejection is eligible for retry; quota/auth/content errors are terminal.
  if(response.status===429)return {status:'retry',code:'EMAIL_RATE_LIMITED'};
  if(result?.ErrorCode>0)return {status:'failed',code:'EMAIL_PROVIDER_REJECTED'};
  return {status:'unknown',code:'EMAIL_PROVIDER_OUTCOME_UNKNOWN'};
 }catch{return {status:'unknown',code:'EMAIL_TRANSPORT_OUTCOME_UNKNOWN'};}
}
function createEmailNotificationService({pool,env=process.env,fetchImpl=globalThis.fetch,logger=console}){
 let running=false,rerunRequested=false,timer;
 const safeLog=()=>logger.error('EMAIL_NOTIFICATION_FAILED',{code:'EMAIL_INTERNAL'});
 async function prepareSources(){
  const client=await pool.connect();
  try{await client.query('BEGIN');await client.query("SET LOCAL statement_timeout='5s'");
   const {rows}=await client.query(`SELECT * FROM notification_email_sources WHERE prepared_at IS NULL ORDER BY CASE notification_type WHEN 'PANIC_ALERT' THEN 0 ELSE 1 END,created_at LIMIT 50 FOR UPDATE SKIP LOCKED`);
   for(const s of rows){
    const source=(await client.query(SOURCE_SQL[s.notification_type],[s.company_id,s.source_id])).rows[0];
    if(source&&(s.notification_type!=='SHIFT_DELAY'||(source.event_status==='open'&&source.still_due))){
     for(const r of await resolveRecipients(client,s.company_id,s.notification_type))await client.query(
      `INSERT INTO notification_email_deliveries(company_id,notification_type,source_id,user_id,destination_email,address_kind) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [s.company_id,s.notification_type,s.source_id,r.user_id,r.email,r.address_kind]);
    }
    await client.query('UPDATE notification_email_sources SET prepared_at=NOW() WHERE company_id=$1 AND notification_type=$2 AND source_id=$3',[s.company_id,s.notification_type,s.source_id]);
   }await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
 }
 async function deliverOne(){
  const client=await pool.connect();let d,message;
  try{await client.query('BEGIN');await client.query("SET LOCAL statement_timeout='5s'");
   d=(await client.query(`SELECT * FROM notification_email_deliveries WHERE status IN ('pending','retry') AND next_attempt_at<=NOW()
    ORDER BY CASE notification_type WHEN 'PANIC_ALERT' THEN 0 ELSE 1 END,id LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
   if(!d){await client.query('COMMIT');return false;}
   const source=(await client.query(SOURCE_SQL[d.notification_type],[d.company_id,d.source_id])).rows[0];
   const recipients=await resolveRecipients(client,d.company_id,d.notification_type);
   if(!source||!recipients.some(r=>String(r.user_id)===String(d.user_id)&&r.email===d.destination_email&&r.address_kind===d.address_kind)
     ||(d.notification_type==='SHIFT_DELAY'&&(source.event_status!=='open'||!source.still_due))){
    await client.query("UPDATE notification_email_deliveries SET status='cancelled',safe_error_code='EMAIL_POLICY_OR_SOURCE_CHANGED' WHERE id=$1",[d.id]);
    await client.query('COMMIT');return true;
   }
   message=renderMessage(d.notification_type,source);
   await client.query("UPDATE notification_email_deliveries SET status='sending',attempt_count=attempt_count+1,attempted_at=NOW() WHERE id=$1",[d.id]);
   await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  const result=await postmarkDelivery({env,fetchImpl,to:d.destination_email,message,deliveryId:d.id});
  if(result.status==='retry'&&d.attempt_count>=4){result.status='failed';result.code='EMAIL_RETRY_LIMIT';}
  await pool.query(`UPDATE notification_email_deliveries SET status=$2,provider_message_id=$3,safe_error_code=$4,
   sent_at=CASE WHEN $2='sent' THEN NOW() ELSE sent_at END,failed_at=CASE WHEN $2 IN ('failed','unknown') THEN NOW() ELSE failed_at END,
   next_attempt_at=NOW()+INTERVAL '5 minutes' WHERE id=$1 AND status='sending'`,[d.id,result.status,result.messageId||null,result.code||null]);
  return true;
 }
 async function run(){
  if(running){rerunRequested=true;return;}running=true;
  try{
   await pool.query("UPDATE notification_email_deliveries SET status='unknown',safe_error_code='EMAIL_INTERRUPTED_OUTCOME_UNKNOWN',failed_at=NOW() WHERE status='sending' AND attempted_at<NOW()-INTERVAL '2 minutes'");
   await prepareSources();
   const deadline=Date.now()+20000;
   for(let n=0;n<100&&Date.now()<deadline;n++)if(!await deliverOne())break;
   // Preserve the existing SHIFT_DELAY status/time contract, deriving it from the per-address ledger.
   await pool.query(`UPDATE operational_events oe SET email_status=x.status,email_sent_at=CASE WHEN x.status='sent' THEN NOW() ELSE oe.email_sent_at END,
     email_error=CASE WHEN x.status='failed' THEN 'EMAIL_DELIVERY_FAILED' ELSE NULL END,updated_at=NOW()
    FROM (SELECT candidate.source_id,CASE WHEN COUNT(d.id)=0 THEN 'failed' WHEN bool_and(d.status='sent') THEN 'sent'
      WHEN bool_or(d.status IN ('pending','retry','sending')) THEN 'processing' ELSE 'failed' END status
      FROM (SELECT s.* FROM notification_email_sources s JOIN operational_events oe ON oe.id=s.source_id
        WHERE s.notification_type='SHIFT_DELAY' AND s.prepared_at IS NOT NULL AND oe.email_status IN ('pending','processing')
        ORDER BY s.created_at LIMIT 100) candidate
      LEFT JOIN notification_email_deliveries d USING(company_id,notification_type,source_id) GROUP BY candidate.source_id) x
    WHERE oe.id=x.source_id AND oe.email_status IS DISTINCT FROM x.status`);
  }catch{safeLog();}finally{running=false;if(rerunRequested){rerunRequested=false;kick();}}
 }
 function kick(){setImmediate(()=>{void run();});}
 function start(){if(timer)return;timer=setInterval(kick,60000);timer.unref?.();kick();}
 function stop(){clearInterval(timer);timer=null;}
 async function results(company,type,source){return (await pool.query(`SELECT user_id,address_kind,status,attempt_count,provider_message_id,safe_error_code,destination_email,created_at,sent_at,failed_at FROM notification_email_deliveries WHERE company_id=$1 AND notification_type=$2 AND source_id=$3 ORDER BY id`,[company,type,source])).rows;}
 return {run,kick,start,stop,results,prepareSources,deliverOne};
}
async function isolateIncidentNotifications(dispatch){
 try{return await dispatch();}catch{return {status:'failed',reason:'NOTIFICATION_DELIVERY_FAILED',notifications:{sms:[],voice:[]}};}
}
module.exports={isolateIncidentNotifications,DEFAULT_ROLES,TYPES,normalizeEmail,resolveRecipients,RECIPIENTS_SQL,SOURCE_SQL,renderMessage,postmarkDelivery,createEmailNotificationService};
