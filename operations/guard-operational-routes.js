const {SESSION_SNAPSHOT_JOIN,SESSION_SNAPSHOT_FIELDS,shiftPunctuality}=require('./guard-shift-punctuality');
const {randomUUID}=require('node:crypto');
const {readOnly,connectBounded}=require('./guard-operational');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function bad(status,code){return Object.assign(new Error(code),{status,code});}
function allowed(auth,permission){return !!auth&&(auth.is_system_owner===true||auth.permissions?.includes(permission));}
function tenant(req){const id=Number(req.auth?.effective_company_id);if(!Number.isSafeInteger(id)||id<1)throw bad(403,'TENANT_REQUIRED');return id;}
function integer(value,max=2147483647){if(!/^[1-9][0-9]*$/.test(String(value)))throw bad(400,'INVALID_ID');const n=Number(value);if(!Number.isSafeInteger(n)||n>max)throw bad(400,'INVALID_ID');return n;}
function date(value){if(!value)return null;if(!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)||!Number.isFinite(Date.parse(value)))throw bad(400,'INVALID_UTC_RANGE');return new Date(value).toISOString();}
function cursor(value){if(!value)return null;try{const d=JSON.parse(Buffer.from(value,'base64url').toString());date(d.at);if(!d.at)throw new Error('INVALID_CURSOR');return [d.at,integer(d.id,Number.MAX_SAFE_INTEGER)];}catch{throw bad(400,'INVALID_CURSOR');}}
function pageSize(value){return value===undefined?20:integer(value,50);}

function buildHistoryQuery(q,companyId,options={}){
 const limit=options.limit||pageSize(q.limit),after=options.ignoreCursor?null:cursor(q.cursor),from=date(q.from),to=date(q.to);
  if(from&&to&&from>to)throw bad(400,'INVALID_UTC_RANGE');
  if(q.severity&&!['normal','attention','critical'].includes(q.severity))throw bad(400,'INVALID_SEVERITY');
  if(q.state&&!['active','completed'].includes(q.state))throw bad(400,'INVALID_STATE');
  if(String(q.guard||'').length>120||String(q.site||'').length>120)throw bad(400,'FILTER_TOO_LONG');
  const params=[companyId],where=['h.company_id=$1',"(h.ended_at IS NOT NULL OR guard_ops_owner_valid(h.company_id,h.guard_id,h.site_id,h.session_id,h.source_type,h.incident_id))"];
  const add=(sql,v)=>{params.push(v);where.push(sql.replace('?',`$${params.length}`));};
  if(options.historyId)add('h.id=?',integer(options.historyId,Number.MAX_SAFE_INTEGER));
  if(q.history_id)add('h.id=?',integer(q.history_id,Number.MAX_SAFE_INTEGER));
  if(q.guard_id)add('h.guard_id=?',integer(q.guard_id));
  if(q.site_id)add('h.site_id=?',integer(q.site_id));
  if(q.session_id)add('h.session_id=?',integer(q.session_id));
  if(q.incident_id)add('h.incident_id=?',integer(q.incident_id,Number.MAX_SAFE_INTEGER));
  if(q.guard)add("h.guard_name ILIKE '%'||?||'%'",q.guard);
  if(q.site)add("h.site_name ILIKE '%'||?||'%'",q.site);
  if(q.severity)add('h.severity=?',q.severity);
  if(q.state)where.push(q.state==='active'?'h.ended_at IS NULL':'h.ended_at IS NOT NULL');
  if(from)add('COALESCE(h.ended_at,clock_timestamp())>=?::timestamptz',from);
  if(to)add('h.started_at<=?::timestamptz',to);
  if(after){params.push(...after);where.push(`(h.started_at,h.id)<($${params.length-1}::timestamptz,$${params.length}::bigint)`);}
  params.push(limit+1);
  return {sql:`SELECT h.*,${SESSION_SNAPSHOT_FIELDS},to_char(h.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS page_started_at,GREATEST(0,FLOOR(EXTRACT(EPOCH FROM(COALESCE(h.ended_at,clock_timestamp())-h.started_at))))::double precision AS duration_seconds,
   GREATEST(0,FLOOR(EXTRACT(EPOCH FROM(COALESCE(h.ended_at,clock_timestamp())-h.started_at))))::double precision AS assessment_duration_seconds,
   CASE WHEN h.source_ended_at>=h.source_started_at THEN EXTRACT(EPOCH FROM(h.source_ended_at-h.source_started_at))::double precision END AS source_duration_seconds,
   CASE WHEN h.source_end_captured_at>=h.source_start_captured_at THEN EXTRACT(EPOCH FROM(h.source_end_captured_at-h.source_start_captured_at))::double precision END AS captured_transition_duration_seconds,
   ${options.withActions===false?"'[]'::jsonb AS actions,false AS actions_more":`COALESCE((SELECT jsonb_agg(a ORDER BY a.id DESC) FROM (SELECT id,action,at,actor_name,note,state FROM guard_operational_actions WHERE company_id=h.company_id AND history_id=h.id ORDER BY id DESC LIMIT 20) a),'[]') AS actions, (SELECT COUNT(*)>20 FROM guard_operational_actions WHERE company_id=h.company_id AND history_id=h.id) AS actions_more`}
   FROM guard_operational_history h ${SESSION_SNAPSHOT_JOIN} WHERE ${where.join(' AND ')} ORDER BY h.started_at DESC,h.id DESC LIMIT $${params.length}`,params};
}

function registerGuardOperationalRoutes({app,pool,requireAuth,service,reporting={}}){
 const route=(fn,permission='guards.view')=>[requireAuth,async(req,res)=>{
  try{
   if(!allowed(req.auth,permission))throw bad(403,'PERMISSION_DENIED');
   const companyId=tenant(req);
   if(permission==='guards.manage'&&(req.auth.access_mode==='read_only'||(req.auth.tenant_context_active&&!req.auth.tenant_context_can_mutate)))throw bad(403,'READ_ONLY_ACCESS');
   res.set('Cache-Control','no-store');await fn(req,res,companyId);
  }catch(e){res.status(e.status||503).json({status:'error',code:e.code&&e.status?e.code:'GUARD_OPERATIONAL_UNAVAILABLE'});}
 }];
 require('./guard-workspace-routes').registerGuardWorkspaceRoutes({app,pool,route,integer,date,...reporting});
 require('../reports/guard-operational-report').registerGuardOperationalReports({app,pool,route,buildHistoryQuery,...reporting});
 app.get('/guards/operational/current',...route(async(_req,res,c)=>res.json({status:'ok',operational:await service.current(c)})));
 app.get('/guards/operational/history',...route(async(req,res,companyId)=>{
  const limit=pageSize(req.query.limit),built=buildHistoryQuery(req.query,companyId);
  const result=await readOnly(pool,c=>c.query(built.sql,built.params));
  const more=result.rows.length>limit,rows=result.rows.slice(0,limit).map(h=>{const {shift_snapshot,...safe}=h;return {...safe,...(h.source_type==='session'?{shift:shiftPunctuality(h)}:{})};}),last=rows.at(-1);
  res.json({status:'ok',items:rows,next_cursor:more?Buffer.from(JSON.stringify({at:last.page_started_at,id:last.id})).toString('base64url'):null});
 }));
 app.get('/guards/operational/history/:id/actions',...route(async(req,res,companyId)=>{
  const id=integer(req.params.id,Number.MAX_SAFE_INTEGER),limit=pageSize(req.query.limit),after=req.query.before?integer(req.query.before,Number.MAX_SAFE_INTEGER):null;
  const result=await readOnly(pool,async c=>c.query('SELECT id,action,at,actor_name,note,state FROM guard_operational_actions WHERE company_id=$1 AND history_id=$2 AND ($3::bigint IS NULL OR id<$3) ORDER BY id DESC LIMIT $4',[companyId,id,after,limit+1]));
  const rows=result.rows.slice(0,limit);res.json({status:'ok',items:rows,next_cursor:result.rows.length>limit?String(rows.at(-1).id):null});
 }));
 async function mutate(req,res,companyId,action){
  const id=integer(req.params.id,Number.MAX_SAFE_INTEGER),requestKey=req.body?.request_id||randomUUID();
  if(!UUID.test(requestKey))throw bad(400,'INVALID_REQUEST_ID');
  const note=action==='note'?req.body?.note:null;
  if(action==='note'&&(typeof note!=='string'||!note.trim()||note.length>2000))throw bad(400,'INVALID_NOTE');
  const actor=integer(req.auth.user_id),client=await connectBounded(pool);
  try{
   await client.query('BEGIN');await client.query("SET LOCAL statement_timeout='5s';SET LOCAL lock_timeout='2s'");
   const scope=(await client.query('SELECT guard_id FROM guard_operational_history WHERE company_id=$1 AND id=$2',[companyId,id])).rows[0];
   if(!scope)throw bad(404,'HISTORY_NOT_FOUND');
   await client.query('SELECT pg_advisory_xact_lock($1::int,$2::int)',[companyId,scope.guard_id]);
   const replay=(await client.query('SELECT * FROM guard_operational_actions WHERE company_id=$1 AND actor_user_id=$2 AND request_key=$3',[companyId,actor,requestKey])).rows[0];
   if(replay){if(String(replay.history_id)!==String(id)||replay.action!==(action==='note'?'note':'acknowledged')||replay.note!==(note?.trim()??null))throw bad(409,'REQUEST_REPLAY_CONFLICT');await client.query('COMMIT');return res.json({status:'ok',action:replay});}
   let event;
   if(action==='acknowledge'){
    const changed=await client.query('UPDATE guard_operational_history SET acknowledged_by=$3,acknowledged_at=clock_timestamp() WHERE company_id=$1 AND id=$2 AND acknowledged_at IS NULL RETURNING *',[companyId,id,actor]);
    if(changed.rowCount===0){await client.query('COMMIT');return res.json({status:'ok',already_acknowledged:true});}
   }
   event=(await client.query('INSERT INTO guard_operational_actions(company_id,history_id,actor_user_id,actor_name,action,note,request_key) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,action,at,actor_name,note',[companyId,id,actor,req.auth.full_name||req.auth.username||String(actor),action==='note'?'note':'acknowledged',note?.trim()??null,requestKey])).rows[0];
   await client.query('COMMIT');res.json({status:'ok',action:event});
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
 }
 app.post('/guards/operational/history/:id/acknowledge',...route((req,res,c)=>mutate(req,res,c,'acknowledge'),'guards.manage'));
 app.post('/guards/operational/history/:id/notes',...route((req,res,c)=>mutate(req,res,c,'note'),'guards.manage'));
}
module.exports={registerGuardOperationalRoutes,buildHistoryQuery};
