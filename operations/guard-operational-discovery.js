const {shiftInstant,shiftContains}=require("./guard-shift-clock");
const {PATROL_TIMING}=require('../patrol/lifecycle');
const BATCH_SIZE=200;
// The only series is an integer series bounded BEFORE expansion, not a series
// spanning activation..now. A schedule's durable cursor supplies its next slot.
const OCCURRENCE_BOUNDS_SQL=`WITH source AS MATERIALIZED (
 SELECT ps.*,s.company_id,s.status AS site_status,COALESCE(co.timezone,'Europe/Athens') AS tz,pp.active AS point_active,
 r.activated_at AT TIME ZONE COALESCE(co.timezone,'Europe/Athens') ::text AS floor_at,
 (ps.created_at AT TIME ZONE COALESCE(co.timezone,'Europe/Athens'))::date+ps.start_time AS anchor
 FROM patrol_schedules ps JOIN sites s ON s.id=ps.site_id JOIN companies co ON co.id=s.company_id
 JOIN patrol_points pp ON pp.id=ps.patrol_point_id CROSS JOIN guard_operational_runtime r WHERE ps.id=$1
), bounds AS (
 SELECT *,CASE WHEN schedule_type='recurring' AND interval_hours>0 THEN
 anchor+GREATEST(0,CEIL(EXTRACT(EPOCH FROM(GREATEST(floor_at,$2::timestamp)-anchor))/(interval_hours*3600))) * (interval_hours||' hours')::interval
 ELSE scheduled_date+scheduled_time END AS first_at FROM source
)`;
const OCCURRENCES_SQL=`${OCCURRENCE_BOUNDS_SQL}, slots AS (
 SELECT b.*,first_at+n*(interval_hours||' hours')::interval AS local_at FROM bounds b
 CROSS JOIN LATERAL generate_series(0,CASE WHEN b.schedule_type='recurring' AND b.interval_hours>0 AND b.first_at<=NOW() AT TIME ZONE b.tz THEN LEAST($3::int-1,FLOOR(EXTRACT(EPOCH FROM((NOW() AT TIME ZONE b.tz)-b.first_at))/(b.interval_hours*3600))::int) ELSE -1 END) n
 WHERE site_status <> 'archived' AND schedule_type='recurring'
 UNION ALL SELECT b.*,first_at FROM bounds b WHERE site_status <> 'archived' AND schedule_type='manual' AND first_at>=floor_at AND first_at<=NOW() AT TIME ZONE tz
) SELECT schedule_type,schedule_id,company_id,site_id,patrol_point_id,tz,local_at::text AS local_at FROM (SELECT slots.*,id AS schedule_id FROM slots) q`;
// Coverage is maintained by per-occurrence deltas; no historical scan at read time.
const COVERAGE_SQL="SELECT COUNT(*) AS ambiguous_patrols FROM guard_operational_occurrences o JOIN sites s ON s.id=o.site_id AND s.company_id=o.company_id WHERE o.company_id=$1 AND o.coverage_limited AND s.status <> 'archived'";
const ownersSql=(instant, suffix) => `SELECT gs.id AS session_id,gs.guard_id,${shiftInstant("gs", "end")} AS shift_end_at
 FROM guard_sessions gs JOIN guards g ON g.id=gs.guard_id AND g.access_mode='standard' JOIN sites owned ON owned.id=g.site_id AND owned.company_id=$1 AND owned.status <> 'archived'
 WHERE gs.site_id=$2 AND ${shiftContains("gs", instant)} ${suffix}`;
const OWNERS_SQL = ownersSql("$3::timestamptz", "LIMIT 2");
const ASSIGNMENT_CANDIDATES_SQL = ownersSql("p.scheduled_at", "ORDER BY gs.id LIMIT $4");

// Revalidate authoritative facts at the final write boundary as well as discovery.
// A receipt is a wake-up signal, never proof of current eligibility/ownership.
async function occurrenceEligibility(c,o){
 const facts=(await c.query(`SELECT COALESCE(co.timezone,'Europe/Athens') AS company_tz,
  CASE WHEN $4='random' THEN rpo.id IS NOT NULL AND rpo.company_id=$1 AND rpo.site_id=$2 AND rpd.company_id=$1 AND rpd.site_id=$2
       ELSE ps.id IS NOT NULL AND ps.site_id=$2 AND ps.schedule_type=$4 END AS source_valid,
  COALESCE(ps.active,true) AS schedule_active,pp.active AS point_active,COALESCE(rpd.timezone,'Europe/Athens') AS source_timezone,
  is_company_operational_at($1,$3::timestamp,$5) AS company_operational
  FROM companies co JOIN sites si ON si.company_id=co.id AND si.id=$2 AND si.status <> 'archived'
  LEFT JOIN patrol_schedules ps ON ps.id=$6
  LEFT JOIN random_patrol_occurrences rpo ON rpo.id=$7
  LEFT JOIN random_patrol_days rpd ON rpd.id=rpo.random_patrol_day_id
  LEFT JOIN patrol_points pp ON pp.id=CASE WHEN $4='random' THEN rpd.patrol_point_id ELSE ps.patrol_point_id END
  WHERE co.id=$1`,[o.company_id,o.site_id,o.local_at,o.schedule_type,o.timezone,o.schedule_id,o.random_occurrence_id])).rows[0];
 const eligible=!!(facts?.source_valid&&facts.company_operational&&facts.point_active&&(o.schedule_type!=='random'||(o.timezone===facts.company_tz&&facts.source_timezone===facts.company_tz)));
 const owners=eligible?(await c.query(OWNERS_SQL,[o.company_id,o.site_id,o.scheduled_at])).rows:[];
 return {facts,eligible,owners};
}
async function observationEligibility(c,o){
 const coordinate=(await c.query(`SELECT COALESCE(occ.local_at,rpo.scheduled_at,$3::timestamptz AT TIME ZONE COALESCE(co.timezone,'Europe/Athens'))::text AS local_at,
  COALESCE(occ.timezone,rpd.timezone,co.timezone,'Europe/Athens') AS timezone,
  COALESCE(occ.scheduled_at, rpo.scheduled_at AT TIME ZONE rpd.timezone, $3::timestamptz) AS scheduled_at
  FROM companies co LEFT JOIN guard_operational_occurrences occ ON occ.company_id=co.id AND occ.source_key=$2
  LEFT JOIN random_patrol_occurrences rpo ON rpo.id=$4 AND rpo.company_id=co.id AND rpo.site_id=$5
  LEFT JOIN random_patrol_days rpd ON rpd.id=rpo.random_patrol_day_id AND rpd.company_id=co.id AND rpd.site_id=$5
  WHERE co.id=$1`,[o.company_id,o.source_key,o.scheduled_at,o.random_occurrence_id,o.site_id])).rows[0];
 if(!coordinate)return false;
 const {facts,eligible,owners}=await occurrenceEligibility(c,{...o,...coordinate});
 return eligible&&facts.schedule_active&&owners.length===1&&Number(owners[0].session_id)===Number(o.session_id)&&Number(owners[0].guard_id)===Number(o.guard_id);
}

async function registerSchedule(c,id){
 const row=(await c.query(`SELECT ps.*,s.company_id,s.status AS site_status,COALESCE(co.timezone,'Europe/Athens') AS tz,pp.active AS point_active,
 r.activated_at AT TIME ZONE COALESCE(co.timezone,'Europe/Athens') ::text AS floor_at,
 md5(jsonb_build_array(s.company_id,s.status,ps.site_id,ps.patrol_point_id,ps.schedule_type,ps.active,ps.created_at,ps.start_time,ps.interval_hours,ps.scheduled_date,ps.scheduled_time,co.timezone,pp.active)::text) AS signature
 FROM patrol_schedules ps JOIN sites s ON s.id=ps.site_id JOIN companies co ON co.id=s.company_id JOIN patrol_points pp ON pp.id=ps.patrol_point_id CROSS JOIN guard_operational_runtime r WHERE ps.id=$1`,[id])).rows[0];
 if(!row){await c.query('UPDATE guard_operational_discovery_jobs SET next_due_at=NULL WHERE schedule_id=$1',[id]);return;}
 await c.query(`INSERT INTO guard_operational_discovery_jobs(schedule_id,company_id,site_id,point_id,signature,next_local_at,next_due_at)
 VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $7 THEN clock_timestamp() ELSE NULL END)
 ON CONFLICT(schedule_id) DO UPDATE SET company_id=EXCLUDED.company_id,site_id=EXCLUDED.site_id,point_id=EXCLUDED.point_id,signature=EXCLUDED.signature,
 next_local_at=EXCLUDED.next_local_at,next_due_at=EXCLUDED.next_due_at
 WHERE guard_operational_discovery_jobs.signature<>EXCLUDED.signature`,[row.id,row.company_id,row.site_id,row.patrol_point_id,row.signature,row.floor_at,row.site_status!=='archived'&&row.active&&row.point_active&&((row.schedule_type==='recurring'&&row.interval_hours>0&&row.start_time&&row.created_at)||(row.schedule_type==='manual'&&row.scheduled_date&&row.scheduled_time))?true:false]);
}
async function insertOccurrence(c,row){
 // The source identity stays compatible with the previously accepted ledger.
 return c.query(`WITH facts AS (SELECT $1::timestamp AS local_at,$1::timestamp AT TIME ZONE $2 AS utc_at), identity AS (SELECT *, $4::text||':'||$5::text||':'||utc_at::text AS legacy_key FROM facts)
 INSERT INTO guard_operational_occurrences(company_id,source_key,site_id,schedule_id,schedule_type,random_occurrence_id,point_id,local_at,timezone,scheduled_at,correction_key,next_assessment_at)
 SELECT $3::integer,CASE WHEN EXISTS(SELECT 1 FROM guard_operational_occurrences prior WHERE prior.company_id=$3 AND prior.source_key=legacy_key AND prior.local_at<>identity.local_at) THEN legacy_key||':wall:'||local_at::text ELSE legacy_key END,$6::integer,$7::bigint,$4::text,$8::bigint,$9::bigint,local_at,$2,utc_at,
 CASE $4 WHEN 'recurring' THEN 'recurring-missed-'||$7::bigint::text||'-'||EXTRACT(EPOCH FROM local_at)::text WHEN 'manual' THEN 'manual-missed-'||$7::bigint::text ELSE 'random-missed-'||$8::bigint::text END,
 GREATEST(clock_timestamp(),utc_at) FROM identity WHERE utc_at>=(SELECT activated_at FROM guard_operational_runtime)
 ON CONFLICT(company_id,source_key) DO NOTHING`,[row.local_at,row.tz,row.company_id,row.schedule_type,String(row.random_occurrence_id??row.schedule_id),row.site_id,row.schedule_id??null,row.random_occurrence_id??null,row.patrol_point_id]);
}
async function registerRandom(c,id){
 const row=(await c.query(`SELECT rpo.id AS random_occurrence_id,rpo.company_id,rpo.site_id,'random' AS schedule_type,rpd.patrol_point_id,COALESCE(rpd.timezone,'Europe/Athens') AS tz,rpo.scheduled_at::text AS local_at
 FROM random_patrol_occurrences rpo JOIN sites si ON si.id=rpo.site_id AND si.company_id=rpo.company_id JOIN random_patrol_days rpd ON rpd.id=rpo.random_patrol_day_id AND rpd.company_id=rpo.company_id AND rpd.site_id=rpo.site_id WHERE rpo.id=$1 AND si.status <> 'archived'`,[id])).rows[0];
 if(row)return insertOccurrence(c,row);
 return {rowCount:0};
}
async function enqueueRescan(c,key,kind,scope,id,from=null,to=null){
 if(!id)return;
 await c.query(`INSERT INTO guard_operational_discovery_rescans(event_key,kind,scope,scope_id,from_at,to_at)
 VALUES($1,$2,$3,$4,COALESCE($5::timestamp,'-infinity'),COALESCE($6::timestamp,'infinity')) ON CONFLICT(event_key) DO NOTHING`,[key,kind,scope,id,from,to]);
}
async function wakeOccurrence(c,where,values){
 // Point lookups are unique/indexed, including ambiguous/unassigned occurrences.
 await c.query(`UPDATE guard_operational_occurrences SET priority=0,next_assessment_at=GREATEST(clock_timestamp(),scheduled_at) WHERE ${where}`,values);
}
async function handleDiscoveryEvent(c,event){
 const p=event.payload,key='receipt:'+event.id;
 if(event.source_type==='schedule'){
  await registerSchedule(c,p.id);await enqueueRescan(c,key,'occurrences','schedule',p.id);
 }else if(event.source_type==='random')await registerRandom(c,p.id);
 else if(event.source_type==='correction')await wakeOccurrence(c,'company_id=$1 AND site_id=$2 AND correction_key=$3',[p.company_id,p.site_id,p.occurrence_key]);
 else if(event.source_type==='patrol'){
  const company=(await c.query('SELECT company_id FROM sites WHERE id=$1',[p.site_id])).rows[0]?.company_id;
  if(company)await wakeOccurrence(c,`company_id=$1 AND site_id=$2 AND ((random_occurrence_id IS NOT NULL AND random_occurrence_id=$3) OR (random_occurrence_id IS NULL AND schedule_id=$4 AND schedule_type=$5 AND local_at=$6::timestamp))`,[company,p.site_id,p.random_occurrence_id,p.schedule_id,p.schedule_type||'recurring',p.scheduled_at]);
 }else if(event.source_type==='session'&&p._ownership_changed){
  for(const [suffix,window] of [['new',p],['old',p._previous_window]])if(window?.site_id&&window.scheduled_shift_start&&window.scheduled_shift_end)await enqueueRescan(c,key+suffix,'occurrences','site',window.site_id,window.scheduled_shift_start,window.scheduled_shift_end);
 }else if(event.source_type==='point'||event.source_type==='company'){
  const scope=event.source_type,id=p.id;await enqueueRescan(c,key+'registry','schedules',scope,id);await enqueueRescan(c,key+'facts','occurrences',scope,id);
 }else if(event.source_type==='interval')await enqueueRescan(c,key,'occurrences','company',p.company_id);
 else if(event.source_type==='guard'){
  await enqueueRescan(c,key,'guard_sessions','guard',p.id);
  for(const [suffix,site] of [['old',p._previous_site_id],['new',p.site_id]])if(site)await enqueueRescan(c,key+suffix,'occurrences','site',site);
 }else if(event.source_type==='site'){
  await enqueueRescan(c,key+'registry','schedules','site',p.id);
  await enqueueRescan(c,key+'facts','occurrences','site',p.id);
 }
}
async function bootstrap(c,budget,work){
 for(const [stream,table] of [['schedules','patrol_schedules'],['random','random_patrol_occurrences']]){
  const cursor=(await c.query('SELECT last_id FROM guard_operational_discovery_progress WHERE stream=$1',[stream])).rows[0].last_id;
  // Source PK keyset is bounded before any joins/expansion.
  const rows=(await c.query(`SELECT id FROM ${table} WHERE id>$1 ORDER BY id LIMIT 200`,[cursor])).rows;
  for(const row of rows){budget();await c.query('BEGIN');try{
   if(stream==='schedules')await registerSchedule(c,row.id);else {const result=await registerRandom(c,row.id);work.generated+=result.rowCount;}
   await c.query('UPDATE guard_operational_discovery_progress SET last_id=$2 WHERE stream=$1',[stream,row.id]);await c.query('COMMIT');work.catalogRows++;
  }catch(e){await c.query('ROLLBACK');throw e;}}
 }
}
async function rescans(c,budget,work){
 const tasks=(await c.query('SELECT *,from_at::text AS from_at,to_at::text AS to_at,after_at::text AS after_at FROM guard_operational_discovery_rescans WHERE completed_at IS NULL ORDER BY due_at,id LIMIT 200')).rows;
 let remaining=BATCH_SIZE;
 for(const task of tasks){if(!remaining)break;budget();await c.query('BEGIN');try{
  let rows;
  if(task.kind==='occurrences'){
   const field={company:'company_id',site:'site_id',schedule:'schedule_id',point:'point_id'}[task.scope];if(!field)throw Error('INVALID_DISCOVERY_SCOPE');
   rows=(await c.query(`SELECT id,local_at::text AS local_at FROM guard_operational_occurrences WHERE ${field}=$1 AND local_at>=$2::timestamp AND local_at<$3::timestamp AND (local_at,id)>($4::timestamp,$5::bigint) ORDER BY local_at,id LIMIT $6`,[task.scope_id,task.from_at,task.to_at,task.after_at,task.after_id,remaining])).rows;
   if(rows.length)await c.query('UPDATE guard_operational_occurrences SET priority=0,next_assessment_at=GREATEST(clock_timestamp(),scheduled_at) WHERE id=ANY($1::bigint[])',[rows.map(r=>r.id)]);
  }else if(task.kind==='schedules'){
   const field={company:'company_id',site:'site_id',point:'point_id'}[task.scope];if(!field)throw Error('INVALID_DISCOVERY_SCOPE');
   rows=(await c.query(`SELECT schedule_id AS id FROM guard_operational_discovery_jobs WHERE ${field}=$1 AND schedule_id>$2 ORDER BY schedule_id LIMIT $3`,[task.scope_id,task.after_id,remaining])).rows;
   for(const row of rows){budget();await registerSchedule(c,row.id);}
  }else{
   rows=(await c.query('SELECT id,site_id,scheduled_shift_start::text AS from_at,scheduled_shift_end::text AS to_at FROM guard_sessions WHERE guard_id=$1 AND id>$2 ORDER BY id LIMIT $3',[task.scope_id,task.after_id,remaining])).rows;
   for(const row of rows)if(row.from_at&&row.to_at)await enqueueRescan(c,'guard-task:'+task.id+':'+row.id,'occurrences','site',row.site_id,row.from_at,row.to_at);
  }
  const last=rows.at(-1),done=rows.length<remaining;
  await c.query(`UPDATE guard_operational_discovery_rescans SET after_id=COALESCE($2::bigint,after_id),after_at=COALESCE($3::timestamp,after_at),due_at=clock_timestamp(),completed_at=CASE WHEN $4 THEN clock_timestamp() ELSE NULL END WHERE id=$1`,[task.id,last?.id,last?.local_at||null,done]);
  await c.query('COMMIT');remaining-=rows.length;work.rescanRows+=rows.length;
 }catch(e){await c.query('ROLLBACK');throw e;}}
}
async function schedules(c,budget,work){
 const jobs=(await c.query('SELECT *,next_local_at::text AS next_local_at FROM guard_operational_discovery_jobs WHERE next_due_at<=clock_timestamp() ORDER BY next_due_at,schedule_id LIMIT 200')).rows;
 let remaining=BATCH_SIZE;
 for(const job of jobs){if(!remaining)break;budget();await c.query('BEGIN');try{
  const rows=(await c.query(OCCURRENCES_SQL,[job.schedule_id,job.next_local_at,remaining])).rows;
  for(const row of rows){budget();const result=await insertOccurrence(c,row);work.generated+=result.rowCount;work.slotsExpanded++;}
  // An empty page can mean the first eligible slot is still in the future.
  // Reuse the exact discovery bounds instead of retaining the activation floor.
  // Existing persisted floor cursors therefore heal on their next normal pass.
  // Only a nonempty page advances beyond its last consumed source coordinate.
  await c.query(`${OCCURRENCE_BOUNDS_SQL}, next AS (
   SELECT CASE WHEN schedule_type='recurring' AND interval_hours>0 THEN
    CASE WHEN $3::timestamp IS NULL THEN first_at ELSE $3::timestamp+(interval_hours||' hours')::interval END
    ELSE scheduled_date+scheduled_time END AS at,bounds.* FROM bounds
  ) UPDATE guard_operational_discovery_jobs j SET next_local_at=COALESCE(n.at,j.next_local_at),next_due_at=CASE WHEN n.site_status='archived' OR NOT n.active OR n.at IS NULL THEN NULL WHEN n.schedule_type='manual' AND n.at<=NOW() AT TIME ZONE n.tz THEN NULL ELSE GREATEST(clock_timestamp(),n.at AT TIME ZONE n.tz) END,last_discovered_at=clock_timestamp() FROM next n WHERE j.schedule_id=n.id`,[job.schedule_id,job.next_local_at,rows.at(-1)?.local_at||null]);
  await c.query('COMMIT');remaining-=Math.max(1,rows.length);work.scheduleJobs++;
 }catch(e){await c.query('ROLLBACK');throw e;}}
}
async function assess(c,budget,work,apply){
 const rows=(await c.query(`SELECT *,local_at::text AS local_at,scheduled_at::text AS scheduled_at FROM guard_operational_occurrences WHERE next_assessment_at<=clock_timestamp() ORDER BY priority,next_assessment_at,id LIMIT 200`)).rows;
 for(const occurrence of rows){budget();await c.query('BEGIN');try{
  const o=(await c.query('SELECT *,local_at::text AS local_at,scheduled_at::text AS scheduled_at FROM guard_operational_occurrences WHERE company_id=$1 AND source_key=$2 FOR UPDATE',[occurrence.company_id,occurrence.source_key])).rows[0];
  const {facts,eligible,owners}=await occurrenceEligibility(c,o);work.ownerCandidates+=owners.length;
  const outcome=(await c.query(`SELECT (SELECT pc.corrected_value FROM patrol_corrections pc WHERE pc.company_id=$1 AND pc.site_id=$2 AND pc.occurrence_key=$3 AND pc.field_name='outcome' ORDER BY pc.corrected_at DESC,pc.id DESC LIMIT 1) AS correction,
   EXISTS(SELECT 1 FROM patrol_logs pl WHERE pl.site_id=$2 AND (($4::bigint IS NOT NULL AND pl.random_occurrence_id=$4) OR ($4::bigint IS NULL AND pl.schedule_id=$5 AND COALESCE(pl.schedule_type,'recurring')=$6 AND pl.scheduled_at=$7::timestamp))) AS completed`,[o.company_id,o.site_id,o.correction_key,o.random_occurrence_id,o.schedule_id,o.schedule_type,o.local_at])).rows[0];
  const recovered=!facts?.schedule_active||(outcome.correction?outcome.correction!=='MISSED':outcome.completed);
  const limited=!!eligible&&owners.length>1&&!recovered;
  if(limited!==o.coverage_limited){
   const delta=limited?1:-1;
   const total=(await c.query('INSERT INTO guard_operational_coverage_totals(company_id,ambiguous_patrols) VALUES($1,GREATEST($2::integer,0)) ON CONFLICT(company_id) DO UPDATE SET ambiguous_patrols=guard_operational_coverage_totals.ambiguous_patrols+$2::integer RETURNING ambiguous_patrols',[o.company_id,delta])).rows[0].ambiguous_patrols;
   await c.query('UPDATE guard_operational_runtime SET ambiguous_patrols=ambiguous_patrols+$1,ambiguous_by_company=jsonb_set(ambiguous_by_company,ARRAY[$2::text],to_jsonb($3::integer),true)',[delta,o.company_id,total]);
  }
  const prior=(await c.query('SELECT * FROM guard_operational_patrol_observations WHERE company_id=$1 AND source_key=$2',[o.company_id,o.source_key])).rows[0];
  if(prior&&(!eligible||owners.length!==1||Number(prior.session_id)!==Number(owners[0].session_id)||Number(prior.guard_id)!==Number(owners[0].guard_id))){
   for(const reason of ['PATROL_OVERDUE','PATROL_MISSED'])await apply(c,prior,'patrol',prior.source_key,reason,'attention',reason==='PATROL_OVERDUE'?'Patrol overdue':'Patrol not completed',false,eligible?'ownership_reassessed':'occurrence_ineligible');
   await c.query('UPDATE guard_operational_patrol_observations SET next_evaluation_at=NULL WHERE company_id=$1 AND source_key=$2',[o.company_id,o.source_key]);
  }
  if(eligible&&owners.length===1){const owner=owners[0];
   const missed=(await c.query(`SELECT LEAST($1::timestamptz+INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes',$2::timestamptz) AS at`,[o.scheduled_at,owner.shift_end_at])).rows[0].at;
   await c.query(`INSERT INTO guard_operational_patrol_observations(company_id,source_key,guard_id,site_id,session_id,schedule_id,schedule_type,random_occurrence_id,scheduled_at,missed_at,correction_key,evaluation_priority,next_evaluation_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,clock_timestamp()) ON CONFLICT(company_id,source_key) DO UPDATE SET guard_id=EXCLUDED.guard_id,session_id=EXCLUDED.session_id,missed_at=EXCLUDED.missed_at,evaluation_priority=0,next_evaluation_at=clock_timestamp()`,[o.company_id,o.source_key,owner.guard_id,o.site_id,owner.session_id,o.schedule_id,o.schedule_type,o.random_occurrence_id,o.scheduled_at,missed,o.correction_key]);
  }
  await c.query('UPDATE guard_operational_occurrences SET owner_count=$3,coverage_limited=$4,next_assessment_at=NULL,last_assessed_at=clock_timestamp(),priority=1 WHERE company_id=$1 AND source_key=$2',[o.company_id,o.source_key,owners.length,limited]);
  await c.query('COMMIT');work.assessed++;
 }catch(e){await c.query('ROLLBACK');throw e;}}
}
async function runDiscovery(c,budget,apply){
 const work={catalogRows:0,scheduleJobs:0,slotsExpanded:0,generated:0,rescanRows:0,assessed:0,ownerCandidates:0};
 await bootstrap(c,budget,work);await rescans(c,budget,work);await schedules(c,budget,work);await assess(c,budget,work,apply);return work;
}
const BACKLOG_SQL=`SELECT EXISTS(SELECT 1 FROM guard_operational_discovery_jobs WHERE next_due_at<=clock_timestamp()) OR EXISTS(SELECT 1 FROM guard_operational_occurrences WHERE next_assessment_at<=clock_timestamp()) OR EXISTS(SELECT 1 FROM guard_operational_discovery_rescans WHERE completed_at IS NULL) OR EXISTS(SELECT 1 FROM patrol_schedules WHERE id>(SELECT last_id FROM guard_operational_discovery_progress WHERE stream='schedules')) OR EXISTS(SELECT 1 FROM random_patrol_occurrences WHERE id>(SELECT last_id FROM guard_operational_discovery_progress WHERE stream='random')) AS pending`;
module.exports={OCCURRENCES_SQL,COVERAGE_SQL,OWNERS_SQL,ASSIGNMENT_CANDIDATES_SQL,BACKLOG_SQL,BATCH_SIZE,handleDiscoveryEvent,runDiscovery,observationEligibility};
