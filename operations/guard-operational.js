const { shiftAccessOpen, shiftAccessExpiry } = require("./guard-shift-clock");
const {SESSION_SNAPSHOT_JOIN,SESSION_SNAPSHOT_FIELDS,shiftPunctuality}=require('./guard-shift-punctuality');
const { PATROL_TIMING } = require('../patrol/lifecycle');
const {advanceDueIncidents, INCIDENT_TRANSITION_BATCH_SIZE} = require('./incident-transitions');

const MONITOR_MS = 60_000;
const STALE_MS = 2 * MONITOR_MS + 5_000;
const RULES = Object.freeze([
  {code:'PANIC_OPEN',enabled:true,source:'incidents.guard_ref + status active/in_progress',recovery:'confirmed resolved only'},
  {code:'PATROL_OVERDUE',enabled:true,source:'existing scheduled/manual/random occurrences; exactly one standard scheduled-session owner',threshold:'existing patrol lifecycle scheduled_at',recovery:'completion or existing outcome correction'},
  {code:'PATROL_MISSED',enabled:true,source:'existing lifecycle missed boundary with unambiguous owner',threshold:`min(scheduled_at + ${PATROL_TIMING.missedAfterMinutes} minutes, shift end)`,recovery:'completion or existing outcome correction; not acknowledgement/logout'},
  {code:'HEARTBEAT_LOSS',enabled:false,reason:'No verified prolonged-loss SLA for background/locked-screen PWA; existing 90-second freshness is not an operational failure threshold'},
  {code:'GPS_STALE',enabled:false,reason:'No verified prolonged GPS-loss SLA for background/locked-screen devices; location unavailable is not proof of failure'},
]);

const {OCCURRENCES_SQL,COVERAGE_SQL,BACKLOG_SQL,BATCH_SIZE,handleDiscoveryEvent,runDiscovery,observationEligibility}=require('./guard-operational-discovery');

const {workspaceSnapshot}=require('./guard-workspace');

async function connectBounded(pool) {
  let expired=false, timer;
  const pending=pool.connect().then(client=>{if(expired){client.release();throw new Error('OPS_POOL_DEADLINE');}return client;});
  try {return await Promise.race([pending,new Promise((_,reject)=>{timer=setTimeout(()=>{expired=true;reject(new Error('OPS_POOL_DEADLINE'));},5000);})]);}
  finally {clearTimeout(timer);}
}
async function readOnly(pool,fn,snapshot=false) {
 const c=await connectBounded(pool);
 try {await c.query(snapshot?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN READ ONLY');await c.query("SET LOCAL statement_timeout='5s'");const out=await fn(c);await c.query('COMMIT');return out;}
 catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
async function apply(c,row,kind,key,reason,severity,description,active,resolution='source_recovered',sourceAt=null,incidentId=null,temporal={}) {
 const startBasis=temporal.startBasis||(kind==='incident'?'incident_trigger':kind==='session'?'session_login':reason==='PATROL_MISSED'?'missed_boundary':'patrol_schedule');
 return c.query("SELECT guard_ops_apply($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) WHERE NOT $10::boolean OR (EXISTS(SELECT 1 FROM sites operation_site WHERE operation_site.id=$3 AND operation_site.status <> 'archived') AND EXISTS(SELECT 1 FROM guards operation_guard JOIN sites owner_site ON owner_site.id=operation_guard.site_id WHERE operation_guard.id=$2 AND owner_site.company_id=$1 AND owner_site.status <> 'archived'))",[row.company_id,row.guard_id,row.site_id,row.session_id??null,kind,String(key),reason,severity,description,active,sourceAt,incidentId,resolution,temporal.capturedAt||null,temporal.endAt||null,temporal.endBasis||null,startBasis]);
}

function createGuardOperationalService({pool,logger=console}) {
 let timer=null,running=false;
 async function reconcile(){
  if(running)return;running=true;let c,locked=false;
  const deadline=Date.now()+50000,work={critical:0,receipts:0,discovered:0,observations:0};
  const budget=()=>{if(Date.now()>deadline)throw new Error('OPS_MONITOR_DEADLINE');};
  try{
   c=await connectBounded(pool);await c.query("SET statement_timeout='5s'");
   locked=(await c.query("SELECT pg_try_advisory_lock(hashtext('aegis:guard-operational-monitor')) AS ok")).rows[0].ok;if(!locked)return;
   // This write owns a short autocommit transaction under the existing leader lock.
   try {
    work.incidentsAdvanced=await advanceDueIncidents(c);
    work.incidentTransitionBatchFull=work.incidentsAdvanced===INCIDENT_TRANSITION_BATCH_SIZE;
   }catch(error){
    work.incidentTransitionFailed=true;
    logger.error('INCIDENT_MONITOR_TRANSITION_FAILED',{code:/^[0-9A-Z]{5}$/.test(error.code||'')?error.code:'INTERNAL'});
   }
   await c.query("SET timezone='UTC'");
   // Current, explicitly linked Panic sources go first, even with a large older
   // outbox/patrol backlog. The anti-join makes successive bounded batches progress.
   const incidents=await c.query(`SELECT i.*,guard_ops_source_time('incident','trigger_time',to_jsonb(i)->>'trigger_time',i.id::text)::text AS trigger_time,i.guard_ref AS guard_id,i.guard_session_id AS session_id,
    (SELECT MIN(e.captured_at)::text FROM guard_operational_source_events e WHERE e.source_type='incident' AND e.payload->>'id'=i.id::text AND e.payload->>'status'='active') AS captured_start
    FROM incidents i JOIN guards g ON g.id=i.guard_ref AND g.access_mode='standard' JOIN sites owned ON owned.id=g.site_id AND owned.company_id=i.company_id JOIN sites s ON s.id=i.site_id AND s.company_id=i.company_id
    WHERE s.status <> 'archived' AND owned.status <> 'archived' AND i.status IN ('active','in_progress') AND (i.guard_session_id IS NULL OR EXISTS(SELECT 1 FROM guard_sessions linked WHERE linked.id=i.guard_session_id AND linked.guard_id=g.id AND linked.site_id=s.id)) AND NOT EXISTS(SELECT 1 FROM guard_operational_history h WHERE h.company_id=i.company_id AND h.guard_id=i.guard_ref AND h.incident_id=i.id AND h.ended_at IS NULL)
    ORDER BY i.trigger_time DESC,i.id DESC LIMIT 200`);
   for(const i of incidents.rows){budget();await apply(c,i,'incident',i.id,'PANIC_OPEN','critical','Open Panic Alert',true,'source_recovered',i.trigger_time,i.id,{capturedAt:i.captured_start});work.critical++;}
   // Bound cleanup independently of receipt age. Invalid ownership cannot keep
   // an active attribution; its immutable history remains in the original tenant.
   const ownership=await c.query(`WITH candidates AS MATERIALIZED (
    SELECT h.* FROM guard_operational_history h WHERE h.ended_at IS NULL
    AND h.id>(SELECT last_id FROM guard_operational_discovery_progress WHERE stream='ownership') ORDER BY h.id LIMIT 200)
    SELECT h.*,guard_ops_owner_valid(h.company_id,h.guard_id,h.site_id,h.session_id,h.source_type,h.incident_id) AS owner_valid FROM candidates h ORDER BY h.id`);
   const invalid=ownership.rows.filter(h=>!h.owner_valid);work.ownershipReviewed=ownership.rowCount;
   // Durable round-robin keyset bounds validation before ownership joins. Keep
   // the cursor unchanged on failure so idempotent cleanup retries safely.
   for(const h of invalid){budget();await apply(c,h,h.source_type,h.source_key,h.reason_code,h.severity,h.description,false,'ownership_invalidated');}
   await c.query("UPDATE guard_operational_discovery_progress SET last_id=$1 WHERE stream='ownership'",[ownership.rowCount<BATCH_SIZE?0:ownership.rows.at(-1).id]);
   for(const critical of [true,false]){
    const pending=await c.query(`SELECT *,captured_at::text AS captured_at FROM guard_operational_source_events WHERE processed_at IS NULL AND ${critical?"source_type='incident'":"source_type<>'incident'"} ORDER BY ${critical?'id':"CASE WHEN source_type IN ('correction','schedule') THEN 0 ELSE 1 END,id"} LIMIT 200`);
    for(const event of pending.rows){budget();await c.query('BEGIN');
     try{
      const p=event.payload;await handleDiscoveryEvent(c,event);
      if(event.source_type==='correction'){
       await c.query('UPDATE guard_operational_patrol_observations SET evaluation_priority=0,next_evaluation_at=clock_timestamp() WHERE company_id=$1 AND site_id=$2 AND correction_key=$3',[p.company_id,p.site_id,p.occurrence_key]);
      }else if(event.source_type==='schedule'){
       // Related occurrences are rechecked through the durable bounded rescan job.
      }else{
       const row=(await c.query("SELECT s.company_id,COALESCE(co.timezone,'Europe/Athens') AS tz FROM sites s JOIN companies co ON co.id=s.company_id WHERE s.id=$1",[p.site_id])).rows[0];
       if(row){
        const sourceDate=async field=>(await c.query('SELECT guard_ops_receipt_time($1::jsonb,$2,$3,$4)::text AS t',[JSON.stringify(p),field,event.source_type,event.id])).rows[0].t;
        const scheduledDate=async value=>value?(await c.query('SELECT guard_ops_source_utc($1,$2)::text AS t',[String(value),row.tz])).rows[0].t:null;
        if(event.source_type==='incident'&&/^[0-9]+$/.test(String(p.guard_ref))&&Number(p.company_id)===row.company_id){
         await apply(c,{...p,company_id:row.company_id,guard_id:Number(p.guard_ref),session_id:p.guard_session_id},'incident',p.id,'PANIC_OPEN','critical','Open Panic Alert',['active','in_progress'].includes(p.status),'incident_resolved',await sourceDate('trigger_time'),p.id,{capturedAt:event.captured_at,endAt:await sourceDate('resolved_time'),endBasis:p.resolved_time?'incident_resolution':null});
        }else if(event.source_type==='session'){
         await apply(c,{...p,company_id:row.company_id,session_id:p.id},'session',p.id,'DUTY_SESSION','normal','Guard session',!p.logout_time,'session_ended',await sourceDate('login_time'),null,{capturedAt:event.captured_at,endAt:await sourceDate('logout_time'),endBasis:p.logout_time?'session_logout':null});
        }else if(event.source_type==='patrol'){
         const found=await c.query(`UPDATE guard_operational_patrol_observations SET evaluation_priority=0,next_evaluation_at=clock_timestamp() WHERE company_id=$1 AND site_id=$2 AND ((random_occurrence_id IS NOT NULL AND random_occurrence_id=$3) OR (random_occurrence_id IS NULL AND schedule_id=$4 AND schedule_type=$5 AND scheduled_at=$6::timestamp AT TIME ZONE $7)) RETURNING source_key`,[row.company_id,p.site_id,p.random_occurrence_id,p.schedule_id,p.schedule_type||'recurring',p.scheduled_at,row.tz]);
         if(!found.rowCount&&p.completion_status==='completed_late'){
          const owner={...p,company_id:row.company_id,source_key:'log:'+p.id,scheduled_at:await scheduledDate(p.scheduled_at)};
          if(await observationEligibility(c,owner)){
          await apply(c,owner,'patrol','log:'+p.id,'PATROL_COMPLETED_LATE','attention','Late patrol completion confirmed',true,'late_completion_observed',await scheduledDate(p.scheduled_at),null,{capturedAt:event.captured_at});
          await apply(c,owner,'patrol','log:'+p.id,'PATROL_COMPLETED_LATE','attention','Late patrol completion confirmed',false,'late_completion_observed',null,null,{capturedAt:event.captured_at,endAt:await sourceDate('patrol_time'),endBasis:'patrol_completion'});
          }
         }
        }
       }
      }
      await c.query('UPDATE guard_operational_source_events SET processed_at=clock_timestamp() WHERE id=$1',[event.id]);await c.query('COMMIT');work.receipts++;
     }catch(error){await c.query('ROLLBACK');throw error;}
    }
   }
   const resolved=await c.query(`SELECT h.*,guard_ops_source_time('incident','resolved_time',to_jsonb(i)->>'resolved_time',i.id::text)::text AS resolved_time,(SELECT MIN(e.captured_at)::text FROM guard_operational_source_events e WHERE e.source_type='incident' AND e.payload->>'id'=i.id::text AND e.payload->>'status'='resolved') AS captured_end FROM guard_operational_history h JOIN incidents i ON i.id=h.incident_id AND i.company_id=h.company_id AND i.guard_ref=h.guard_id WHERE h.ended_at IS NULL AND h.source_type='incident' AND i.status='resolved' ORDER BY h.id LIMIT 200`);
   for(const h of resolved.rows){budget();await apply(c,h,'incident',h.source_key,'PANIC_OPEN','critical',h.description,false,'incident_resolved',null,null,{capturedAt:h.captured_end,endAt:h.resolved_time,endBasis:h.resolved_time?'incident_resolution':null});}
   const sessions=await c.query(`SELECT gs.*,gs.id AS session_id,s.company_id,guard_ops_source_time('session','login_time',to_jsonb(gs)->>'login_time',gs.id::text) ::text AS source_login,(SELECT MIN(e.captured_at)::text FROM guard_operational_source_events e WHERE e.source_type='session' AND e.payload->>'id'=gs.id::text AND e.payload->>'logout_time' IS NULL) AS captured_start FROM guard_sessions gs JOIN sites s ON s.id=gs.site_id JOIN companies co ON co.id=s.company_id JOIN guards g ON g.id=gs.guard_id AND g.access_mode='standard' JOIN sites owned ON owned.id=g.site_id AND owned.company_id=s.company_id
    WHERE s.status <> 'archived' AND owned.status <> 'archived' AND gs.logout_time IS NULL AND ${shiftAccessOpen("gs")} AND NOT EXISTS(SELECT 1 FROM guard_operational_history h WHERE h.company_id=s.company_id AND h.guard_id=gs.guard_id AND h.source_type='session' AND h.source_key=gs.id::text AND h.ended_at IS NULL) ORDER BY gs.id LIMIT 200`);
   for(const gs of sessions.rows){budget();await apply(c,gs,'session',gs.id,'DUTY_SESSION','normal','Guard session',true,'session_ended',gs.source_login,null,{capturedAt:gs.captured_start});}
   const ended=await c.query(`SELECT h.*,guard_ops_source_time('session','logout_time',to_jsonb(gs)->>'logout_time',gs.id::text) ::text AS source_logout,(SELECT MIN(e.captured_at)::text FROM guard_operational_source_events e WHERE e.source_type='session' AND e.payload->>'id'=gs.id::text AND e.payload->>'logout_time' IS NOT NULL) AS captured_end FROM guard_operational_history h JOIN guard_sessions gs ON gs.id=h.session_id JOIN companies co ON co.id=h.company_id WHERE h.source_type='session' AND h.ended_at IS NULL AND (gs.logout_time IS NOT NULL OR ${shiftAccessExpiry("gs")} <= NOW()) ORDER BY h.id LIMIT 200`);
   for(const h of ended.rows){budget();await apply(c,h,'session',h.source_key,'DUTY_SESSION','normal',h.description,false,'session_ended',null,null,{capturedAt:h.captured_end,endAt:h.source_logout,endBasis:h.source_logout?'session_logout':null});}
   work.discovery=await runDiscovery(c,budget,apply);work.discovered=work.discovery.generated;
   // Only due/woken observations are evaluated. Terminal or unchanged active
   // causes have no next due time. Latest corrections can wake either at any time.
   const observations=await c.query(`WITH due AS (SELECT * FROM guard_operational_patrol_observations WHERE next_evaluation_at<=clock_timestamp() ORDER BY evaluation_priority,next_evaluation_at,company_id,source_key LIMIT 200)
    SELECT o.*,COALESCE(ps.active,true) AS schedule_active,
    completed.id IS NOT NULL AS completed_present,guard_ops_source_time('patrol','patrol_time',to_jsonb(completed)->>'patrol_time',completed.id::text)::text AS completed_at,receipt.captured_at AS completed_captured_at,
    (SELECT pc.corrected_value FROM patrol_corrections pc WHERE pc.company_id=o.company_id AND pc.site_id=o.site_id AND pc.occurrence_key=o.correction_key AND pc.field_name='outcome' ORDER BY pc.corrected_at DESC,pc.id DESC LIMIT 1) AS correction,
    o.missed_at<=NOW() AS missed FROM due o JOIN companies co ON co.id=o.company_id LEFT JOIN patrol_schedules ps ON ps.id=o.schedule_id
    LEFT JOIN LATERAL (SELECT pl.id,pl.patrol_time FROM patrol_logs pl WHERE pl.site_id=o.site_id AND ((o.random_occurrence_id IS NOT NULL AND pl.random_occurrence_id=o.random_occurrence_id) OR (o.random_occurrence_id IS NULL AND pl.schedule_id=o.schedule_id AND COALESCE(pl.schedule_type,'recurring')=o.schedule_type AND pl.scheduled_at=o.scheduled_at AT TIME ZONE COALESCE(co.timezone,'Europe/Athens'))) ORDER BY pl.patrol_time,pl.id LIMIT 1) completed ON true
    LEFT JOIN LATERAL (SELECT MIN(e.captured_at)::text AS captured_at FROM guard_operational_source_events e WHERE e.source_type='patrol' AND e.payload->>'id'=completed.id::text) receipt ON true ORDER BY o.evaluation_priority,o.next_evaluation_at,o.company_id,o.source_key`);
   for(const o of observations.rows){budget();await c.query('BEGIN');try{
    const valid=await observationEligibility(c,o);
    const recovered=!valid||!o.schedule_active||(o.correction?['COMPLETED','COMPLETED_LATE'].includes(o.correction):o.completed_present);
    const missed=o.correction==='MISSED'||o.missed;
    const closeReason=!o.schedule_active?'schedule_disabled':!valid?'occurrence_ineligible_or_ownership_reassessed':o.correction?'patrol_outcome_corrected':'patrol_completed';
    const endAt=valid&&recovered&&!o.correction&&o.schedule_active?o.completed_at:null;const capturedAt=endAt?o.completed_captured_at:null;
    await apply(c,o,'patrol',o.source_key,'PATROL_OVERDUE','attention','Patrol overdue',!recovered&&!missed,recovered?closeReason:'missed_boundary_reached',o.scheduled_at,null,{capturedAt,endAt:recovered?endAt:o.missed_at,endBasis:recovered?(endAt?'patrol_completion':null):'missed_boundary'});
    await apply(c,o,'patrol',o.source_key,'PATROL_MISSED','attention','Patrol not completed',!recovered&&missed,closeReason,o.missed_at,null,{capturedAt,endAt,endBasis:endAt?'patrol_completion':null});
    await c.query('UPDATE guard_operational_patrol_observations SET evaluation_priority=1,last_evaluated_at=clock_timestamp(),terminal_at=CASE WHEN $3 THEN clock_timestamp() ELSE NULL END,next_evaluation_at=$4 WHERE company_id=$1 AND source_key=$2',[o.company_id,o.source_key,recovered,!recovered&&!missed?o.missed_at:null]);
    await c.query('COMMIT');work.observations++;
   }catch(error){await c.query('ROLLBACK');throw error;}}
   const pending=(await c.query('SELECT EXISTS(SELECT 1 FROM guard_operational_source_events WHERE processed_at IS NULL) OR EXISTS(SELECT 1 FROM guard_operational_patrol_observations WHERE next_evaluation_at<=clock_timestamp()) AS pending')).rows[0].pending;
   const discoveryPending=(await c.query(BACKLOG_SQL)).rows[0].pending;
   const backlog=pending||discoveryPending||invalid.length===BATCH_SIZE||[incidents,resolved,sessions,ended].some(r=>r.rowCount===BATCH_SIZE);
   await c.query('UPDATE guard_operational_runtime SET last_success_at=clock_timestamp(),work_backlog=$1,last_work=$2',[backlog,JSON.stringify(work)]);
   return work;
  }catch(error){logger.error('GUARD_OPERATIONAL_MONITOR_UNAVAILABLE',{code:/^[0-9A-Z]{5}$/.test(error.code||'')?error.code:'INTERNAL'});if(c)await c.query('UPDATE guard_operational_runtime SET last_failure_at=clock_timestamp()').catch(()=>{});}
  finally{if(c){if(locked)await c.query("SELECT pg_advisory_unlock(hashtext('aegis:guard-operational-monitor'))").catch(()=>{});await c.query('RESET statement_timeout;RESET timezone').catch(()=>{});c.release();}running=false;}
 }
 async function current(companyId,reviewOffset=0){
  try{return await readOnly(pool,async c=>{
   const runtime=(await c.query('SELECT *,clock_timestamp() AS now FROM guard_operational_runtime')).rows[0];if(!runtime)return {status:'unavailable',rules:RULES};
   const fresh=!runtime.work_backlog&&runtime.last_success_at&&new Date(runtime.now)-new Date(runtime.last_success_at)<=STALE_MS&&(!runtime.last_failure_at||runtime.last_failure_at<=runtime.last_success_at);
   const rows=await c.query(`SELECT h.guard_id,h.guard_name,h.site_id,h.site_name,bool_or(h.source_type='session' AND EXISTS(SELECT 1 FROM sites duty_site WHERE duty_site.id=h.site_id AND duty_site.status='active')) AS on_duty,
    CASE WHEN bool_or(h.severity='critical') THEN 'critical' WHEN bool_or(h.severity='attention') THEN 'attention' ELSE 'normal' END AS severity,
    COALESCE(jsonb_agg(jsonb_build_object('id',h.id,'reason_code',h.reason_code,'description',h.description,'severity',h.severity,'started_at',h.started_at,'observed_at',h.observed_at,'source_started_at',h.source_started_at,'source_start_basis',h.source_start_basis,'source_start_captured_at',h.source_start_captured_at,'incident_id',h.incident_id,'site_id',h.site_id,'site_name',h.site_name,'session_id',h.session_id,'acknowledged_at',h.acknowledged_at,'assessment_duration_seconds',GREATEST(0,FLOOR(EXTRACT(EPOCH FROM(clock_timestamp()-h.started_at)))),'duration_seconds',GREATEST(0,FLOOR(EXTRACT(EPOCH FROM(clock_timestamp()-h.started_at)))) ) ORDER BY CASE h.severity WHEN 'critical' THEN 0 ELSE 1 END,h.started_at) FILTER(WHERE h.severity<>'normal'),'[]') AS causes
    FROM guard_operational_history h WHERE h.company_id=$1
    AND NOT EXISTS(SELECT 1 FROM guard_ops_shift_review_patrols review WHERE review.company_id=$1 AND review.history_id=h.id)
    AND (h.source_type<>'session' OR EXISTS(SELECT 1 FROM sites duty_site WHERE duty_site.id=h.site_id AND duty_site.status='active')) AND EXISTS(SELECT 1 FROM sites live_site WHERE live_site.id=h.site_id AND live_site.status <> 'archived') AND EXISTS(SELECT 1 FROM guards live_guard JOIN sites live_owner ON live_owner.id=live_guard.site_id WHERE live_guard.id=h.guard_id AND live_owner.company_id=$1 AND live_owner.status <> 'archived') AND h.ended_at IS NULL AND guard_ops_owner_valid(h.company_id,h.guard_id,h.site_id,h.session_id,h.source_type,h.incident_id) GROUP BY h.guard_id,h.guard_name,h.site_id,h.site_name ORDER BY h.site_id,h.guard_id`,[companyId]);
   const duty=await c.query(`SELECT h.guard_id,h.site_id,h.session_id,h.source_started_at,h.source_ended_at,h.ended_at,${SESSION_SNAPSHOT_FIELDS}
    FROM guard_operational_history h ${SESSION_SNAPSHOT_JOIN}
    WHERE h.company_id=$1 AND EXISTS(SELECT 1 FROM sites live_site WHERE live_site.id=h.site_id AND live_site.status = 'active') AND h.source_type='session' AND h.ended_at IS NULL
    AND guard_ops_owner_valid(h.company_id,h.guard_id,h.site_id,h.session_id,h.source_type,h.incident_id)`,[companyId]);
   const shifts=new Map();
   for(const h of duty.rows){const key=h.guard_id+':'+h.site_id;if(!shifts.has(key))shifts.set(key,[]);shifts.get(key).push(shiftPunctuality(h));}
   for(const row of rows.rows)row.duty_sessions=shifts.get(row.guard_id+':'+row.site_id)||[];
   const workspace=await workspaceSnapshot(c,companyId,reviewOffset);
   const ambiguous=workspace.assignments.count;
   return {status:fresh?'ready':'stale',activated_at:runtime.activated_at,checked_at:runtime.last_success_at,stale_after_seconds:STALE_MS/1000,workspace,ambiguous_patrols:ambiguous,coverage:{status:ambiguous?'limited':'no_known_ambiguity',ambiguous_patrols:ambiguous,checked_at:runtime.last_success_at},rules:RULES,guards:rows.rows};
  },true);}catch{return {status:'unavailable',rules:RULES};}
 }
 return {reconcile,current,start(){if(!timer){reconcile();timer=setInterval(reconcile,MONITOR_MS);timer.unref?.();}},stop(){clearInterval(timer);timer=null;}};
}
module.exports={createGuardOperationalService,OCCURRENCES_SQL,COVERAGE_SQL,BATCH_SIZE,RULES,MONITOR_MS,STALE_MS,readOnly,connectBounded};
