const {readOnly, connectBounded} = require('./guard-operational');
const {OWNERS_SQL} = require('./guard-operational-discovery');
const {workspaceError, queuePage, reviewDetails, writeReview, reviewGroups, ASSIGNMENT_REASON, PAGE_SIZE} = require('./guard-workspace');
const {withOperationalExport, secureRenderer, escape, MAX_RECORDS, MAX_ACTIONS, MAX_HTML_BYTES} = require('../reports/guard-operational-report');
const {pdfShell,sendPdf} = require('../reports/shift-reports');

const REVISION = /^[a-f0-9]{32}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const root = '/guards/operational/workspace';
const offsetOf = (value, integer) => value === undefined ? 0 : integer(value, 1000000);
const requireKind = kind => {
  if (!['reviews','assignments'].includes(kind)) throw workspaceError(404,'UNKNOWN_WORKSPACE_CATEGORY');
  return kind;
};
const dayOf = value => {
  if (typeof value !== 'string'||!DAY.test(value)||!Number.isFinite(Date.parse(value))||
      new Date(value).toISOString().slice(0,10)!==value) throw workspaceError(400,'INVALID_DAY');
  return value;
};

async function requireSite(client, company, site, lock = false) {
  const {rowCount} = await client.query(`SELECT 1 FROM sites s JOIN companies co ON co.id=s.company_id
    WHERE s.company_id=$1 AND s.id=$2 AND s.status<>'archived' AND co.status IN ('active','pilot') ${lock?'FOR SHARE OF s,co':''}`,[company,site]);
  if (!rowCount) throw workspaceError(404,'WORKSPACE_SCOPE_NOT_FOUND');
}

async function getActions(client, company, ids, limit, offset = 0) {
  const {rows} = await client.query(`SELECT id,history_id,action,at,actor_name,note,state FROM guard_operational_actions
    WHERE company_id=$1 AND history_id=ANY($2::bigint[]) ORDER BY id DESC LIMIT $3 OFFSET $4`,[company,ids,limit+1,offset]);
  return rows;
}

async function assignmentDetails(client, company, site, day, limit, offset = 0, actionLimit = limit) {
  const {rows} = await client.query(`WITH past AS (
    SELECT DISTINCT ON (occurrence_id) occurrence_id,active,at,basis,occurrence FROM guard_ops_assignment_history
    WHERE company_id=$1 AND site_id=$2 AND local_day=$3 ORDER BY occurrence_id,id DESC)
    SELECT past.occurrence_id,past.active,past.at,past.basis,past.occurrence,COALESCE(to_jsonb(pp)->>'point_name',to_jsonb(pp)->>'name') AS point_name
    FROM past LEFT JOIN patrol_points pp ON pp.id=(past.occurrence->>'point_id')::bigint AND pp.site_id=$2
    ORDER BY past.occurrence_id LIMIT $4 OFFSET $5`,[company,site,day,limit+1,offset]);
  const keys = rows.slice(0,limit).map(row=>row.occurrence.correction_key);
  const [history,corrections] = await Promise.all([
    client.query(`SELECT id,occurrence_id,active,at,basis FROM guard_ops_assignment_history
      WHERE company_id=$1 AND site_id=$2 AND local_day=$3 ORDER BY id DESC LIMIT $4 OFFSET $5`,[company,site,day,actionLimit+1,offset]),
    client.query(`SELECT pc.id,pc.occurrence_key,pc.corrected_at,pc.corrected_by,pc.original_value,pc.corrected_value,pc.reason,
        COALESCE(to_jsonb(u)->>'full_name',to_jsonb(u)->>'username') AS actor_name
       FROM patrol_corrections pc LEFT JOIN users u ON u.id=pc.corrected_by
       WHERE pc.company_id=$1 AND pc.site_id=$2 AND pc.occurrence_key=ANY($3::text[])
       ORDER BY pc.id DESC LIMIT $4`,[company,site,keys,MAX_ACTIONS+1]),
  ]);
  if (corrections.rows.length>MAX_ACTIONS) throw workspaceError(413,'WORKSPACE_ACTION_LIMIT');
  const items = rows.slice(0,limit).map(({occurrence, ...row})=>({
    ...row,source_key:occurrence.source_key,schedule_id:occurrence.schedule_id,schedule_type:occurrence.schedule_type,
    random_occurrence_id:occurrence.random_occurrence_id,point_id:occurrence.point_id,scheduled_at:occurrence.scheduled_at,
    timezone:occurrence.timezone,local_at:occurrence.local_at,correction_key:occurrence.correction_key,
  }));
  if (items.some(row=>row.active)) {
    const candidateLimit = actionLimit===limit?20:MAX_ACTIONS;
    // Use the same eligibility window as assessment. A reassessment may still be pending.
    const candidates = await client.query(`SELECT p.occurrence_id,gs.session_id,gs.guard_id,g.full_name
      FROM jsonb_to_recordset($3::jsonb) p(occurrence_id bigint,local_at text)
      CROSS JOIN LATERAL (${OWNERS_SQL.replace('$3::timestamp','p.local_at::timestamp').replace('LIMIT 2','ORDER BY gs.id LIMIT $4')}) gs
      JOIN guards g ON g.id=gs.guard_id ORDER BY p.occurrence_id,gs.session_id LIMIT $5`,
      [company,site,JSON.stringify(items.filter(row=>row.active)),candidateLimit+1,MAX_ACTIONS+1]);
    if (actionLimit!==limit&&candidates.rows.length>MAX_ACTIONS)throw workspaceError(413,'WORKSPACE_PDF_LIMIT');
    for (const item of items) {
      const current = candidates.rows.filter(row=>String(row.occurrence_id)===String(item.occurrence_id));
      item.candidates = current.length>=2?current.slice(0,candidateLimit):[];
      item.candidates_more = current.length>candidateLimit;
    }
  }
  const moreRecords=rows.length>limit;
  const moreActions=history.rows.length>actionLimit;
  return {items,history:history.rows.slice(0,actionLimit),corrections:corrections.rows,moreRecords,moreActions,
    next:moreRecords||moreActions?offset+limit:null};
}

async function workspaceHistory(client, company, kind, query, offset, limit) {
  const args=[company,query.site||null,query.guard||null,query.from||null,query.to||null,query.state||null,limit+1,offset];
  const sql = kind === 'reviews'
    ? `WITH current AS (${reviewGroups('p.company_id=$1')}), reviews AS (
         SELECT g.site_id,g.guard_id,g.session_id,g.guard_name,g.site_name,g.shift_start,g.shift_end,g.shift_end_at,g.timezone,g.revision,g.patrol_count,
           'pending' AS state,NULL::text AS actor_name,NULL::timestamptz AS reviewed_at
         FROM current g WHERE NOT EXISTS (SELECT 1 FROM guard_ops_shift_review_actions a
           WHERE (a.company_id,a.site_id,a.guard_id,a.session_id,a.revision)=(g.company_id,g.site_id,g.guard_id,g.session_id,g.revision) AND a.action='completed')
         UNION ALL
         SELECT a.site_id,a.guard_id,a.session_id,a.snapshot->'review'->>'guard_name',a.snapshot->'review'->>'site_name',
           a.snapshot->'review'->>'shift_start',a.snapshot->'review'->>'shift_end',(a.snapshot->'review'->>'shift_end_at')::timestamptz,
           a.snapshot->'review'->>'timezone',a.revision,(a.snapshot->'review'->>'patrol_count')::int,'completed',a.actor_name,a.at
         FROM guard_ops_shift_review_actions a WHERE a.company_id=$1 AND a.action='completed')
       SELECT r.* FROM reviews r JOIN sites s ON s.id=r.site_id AND s.company_id=$1 AND s.status<>'archived'
       WHERE ($2::int IS NULL OR r.site_id=$2) AND ($3::int IS NULL OR r.guard_id=$3)
         AND ($4::timestamptz IS NULL OR r.shift_end_at>=$4) AND ($5::timestamptz IS NULL OR r.shift_end_at<=$5)
         AND ($6::text IS NULL OR r.state=$6) AND EXISTS(SELECT 1 FROM companies WHERE id=$1 AND status IN ('active','pilot'))
       ORDER BY r.shift_end_at DESC,r.session_id DESC,r.state,r.revision LIMIT $7 OFFSET $8`
    : `WITH issues AS (SELECT DISTINCT ON (h.occurrence_id) h.*,s.name AS site_name
         FROM guard_ops_assignment_history h JOIN sites s ON (s.company_id,s.id)=(h.company_id,h.site_id) AND s.status<>'archived'
         JOIN companies c ON c.id=h.company_id AND c.status IN ('active','pilot')
         WHERE h.company_id=$1 AND ($2::int IS NULL OR h.site_id=$2) AND $3::int IS NULL
         ORDER BY h.occurrence_id,h.id DESC)
       SELECT site_id,site_name,local_day::text AS day,occurrence_id,occurrence->>'source_key' AS source_key,
         occurrence->>'scheduled_at' AS scheduled_at,occurrence->>'timezone' AS timezone,at,basis,
         CASE WHEN active THEN 'pending' ELSE 'completed' END AS state FROM issues
       WHERE ($4::timestamptz IS NULL OR (occurrence->>'scheduled_at')::timestamptz>=$4)
         AND ($5::timestamptz IS NULL OR (occurrence->>'scheduled_at')::timestamptz<=$5)
         AND ($6::text IS NULL OR active=($6='pending'))
       ORDER BY at DESC,occurrence_id DESC LIMIT $7 OFFSET $8`;
  const {rows} = await client.query(sql,args);
  return {items:rows.slice(0,limit),next:rows.length>limit?offset+limit:null};
}

function reportHtml(title, company, parts) {
  let zone=company.timezone||'Europe/Athens';
  try {new Intl.DateTimeFormat('en',{timeZone:zone});} catch {zone='UTC';}
  const when=value=>value&&Number.isFinite(Date.parse(value))?new Intl.DateTimeFormat('en-GB',{timeZone:zone,dateStyle:'medium',timeStyle:'medium'}).format(new Date(value)):'Unknown';
  const lines=parts.map(part=>`<section><h2>${escape(part.title)}</h2><ul>${part.lines.map(entry=>
    `<li>${escape(entry.map(value=>value instanceof Date?when(value):value).join(' · '))}</li>`).join('')}</ul></section>`).join('');
  return pdfShell(title,`<style>li{white-space:pre-wrap;overflow-wrap:anywhere}h2{font-size:15px}</style>
    <p>${escape(company.name)} · Company ${escape(company.id)} · ${escape(zone)} · ${escape(when(company.generated_at))}</p>
    ${lines||'<p>No authorized records match.</p>'}`).replace('<head>','<head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">');
}

function reviewReport(data, actions) {
  const {review:r} = data;
  return [{title:`${r.guard_name} · ${r.site_name} · Shift #${r.session_id}`,lines:[
    [r.shift_start,r.shift_end,r.timezone,data.receipt?'Review complete':'Review pending',r.revision],
    ...data.patrols.map(p=>[p.source_key,p.schedule_type,p.schedule_id??p.random_occurrence_id,p.point_name||p.point_id||'Checkpoint unavailable',
      'Scheduled',new Date(p.scheduled_at),'Deadline',new Date(p.missed_at),'MISSED',p.acknowledged_at?'Acknowledged':'Unacknowledged']),
    ...actions.map(a=>[`Record #${a.history_id}`,a.action,a.actor_name,new Date(a.at),a.note]),
    ...data.revisions.map(a=>['Completed',a.revision,a.actor_name,new Date(a.at),a.note]),
    ...data.notes.map(a=>['Review note',a.revision,a.actor_name,new Date(a.at),a.note]),
  ]}];
}
function assignmentReport(data, day, site) {
  return [{title:`${site} · ${day} · Assignment issues`,lines:[
    ...data.items.map(o=>[o.source_key,o.schedule_type,o.point_name||o.point_id||'Checkpoint unavailable',
      new Date(o.scheduled_at),o.active?ASSIGNMENT_REASON:'Reassessed',
      ...(o.candidates||[]).map(g=>`${g.full_name} (session #${g.session_id})`),o.candidates_more?'Additional candidates exist':'']),
    ...data.history.map(h=>[`Occurrence #${h.occurrence_id}`,h.basis,new Date(h.at)]),
    ...data.corrections.map(c=>[c.occurrence_key,c.actor_name,new Date(c.corrected_at),`${c.original_value} → ${c.corrected_value}`,c.reason]),
  ]}];
}

function registerGuardWorkspaceRoutes({app,pool,route,integer,date,puppeteer,send=sendPdf}) {
  const scopeOf = (req,company) => {
    const revision = req.query.revision;
    if (revision!==undefined&&(typeof revision!=='string'||!REVISION.test(revision))) throw workspaceError(400,'INVALID_REVIEW_REVISION');
    return {company,site:integer(req.params.site),guard:integer(req.params.guard),session:integer(req.params.session),revision};
  };
  const filterOf = (query,kind) => {
    const {state} = query;
    if (state&&!['pending','completed'].includes(state)) throw workspaceError(400,'INVALID_WORKSPACE_STATE');
    const from=date(query.from),to=date(query.to);
    if(from&&to&&from>to)throw workspaceError(400,'INVALID_UTC_RANGE');
    return {site:query.site_id?integer(query.site_id):null,guard:kind==='reviews'&&query.guard_id?integer(query.guard_id):null,from,to,state};
  };
  const showPdf = (req,res,company,title,load) => withOperationalExport(req.auth,async()=>{
    const html=await readOnly(pool,async client=>{
      const {rows:[owner]} = await client.query(`SELECT id,name,timezone,transaction_timestamp() AS generated_at
        FROM companies WHERE id=$1 AND status IN ('active','pilot')`,[company]);
      if (!owner) throw workspaceError(404,'WORKSPACE_SCOPE_NOT_FOUND');
      return reportHtml(title,owner,await load(client));
    },true);
    if(Buffer.byteLength(html,'utf8')>MAX_HTML_BYTES)throw workspaceError(413,'WORKSPACE_PDF_LIMIT');
    await send(res,secureRenderer(puppeteer||require('puppeteer')),html,'Aegis-Link-Operations.pdf',req.query.disposition==='inline'?'inline':'attachment');
  });

  app.get(root+'/queue/:kind',...route(async(req,res,company)=>{
    const data=await readOnly(pool,c=>queuePage(c,company,requireKind(req.params.kind),offsetOf(req.query.offset,integer)),true);
    res.json({status:'ok',...data});
  }));
  app.get(root+'/history/:kind',...route(async(req,res,company)=>{
    const kind=requireKind(req.params.kind);
    const data=await readOnly(pool,c=>workspaceHistory(c,company,kind,filterOf(req.query,kind),offsetOf(req.query.offset,integer),PAGE_SIZE),true);
    res.json({status:'ok',...data});
  }));
  app.get(root+'/history/:kind/pdf',...route(async(req,res,company)=>{
    const kind=requireKind(req.params.kind), filters=filterOf(req.query,kind);
    await showPdf(req,res,company,'Aegis Link · Operations History',async c=>{
      const {items,next}=await workspaceHistory(c,company,kind,filters,0,MAX_RECORDS);
      if(next!==null)throw workspaceError(413,'WORKSPACE_PDF_LIMIT');
      return items.map(r=>kind==='reviews'?{title:`${r.guard_name} · ${r.site_name} · Shift #${r.session_id}`,
        lines:[[r.shift_start,r.shift_end,r.timezone,r.state,`${r.patrol_count} missed patrols`,r.revision,r.actor_name,r.reviewed_at]]}:
        {title:`${r.site_name} · ${r.day}`,lines:[[r.source_key,new Date(r.scheduled_at),r.basis,r.state,r.at]]});
    });
  }));

  app.get(root+'/incidents/:id',...route(async(req,res,company)=>{
    if(req.auth.is_system_owner!==true&&!req.auth.permissions?.includes('incidents.view'))throw workspaceError(403,'PERMISSION_DENIED');
    const id=integer(req.params.id,Number.MAX_SAFE_INTEGER);
    const {rows:[incident]}=await readOnly(pool,c=>c.query(`SELECT i.id AS "incidentDbId",i.status,i.incident_ref AS "incidentRef",
      s.name AS site,g.full_name AS guard,i.trigger_time AS "triggerTime",i.incident_latitude AS "incidentLatitude",
      i.incident_longitude AS "incidentLongitude",i.incident_accuracy AS "incidentAccuracy",i.incident_address AS "incidentAddress"
      FROM incidents i JOIN sites s ON (s.company_id,s.id)=(i.company_id,i.site_id) AND s.status<>'archived'
      JOIN guards g ON g.id=i.guard_ref AND g.access_mode='standard'
      JOIN sites owner ON owner.id=g.site_id AND owner.company_id=i.company_id AND owner.status<>'archived'
      JOIN companies co ON co.id=i.company_id AND co.status IN ('active','pilot')
      WHERE i.company_id=$1 AND i.id=$2 AND i.status IN ('active','in_progress')`,[company,id]));
    if(!incident)throw workspaceError(404,'LIVE_INCIDENT_NOT_FOUND');
    res.json({status:'ok',incident});
  }));

  const reviewPath=root+'/reviews/:site/:guard/:session';
  app.get(reviewPath,...route(async(req,res,company)=>{
    const scope=scopeOf(req,company),offset=offsetOf(req.query.offset,integer);
    const data=await readOnly(pool,async c=>{
      await requireSite(c,company,scope.site);
      const review=await reviewDetails(c,scope,PAGE_SIZE,offset);
      return review;
    },true);
    res.json({status:'ok',...data});
  }));
  app.get(reviewPath+'/pdf',...route(async(req,res,company)=>{
    const scope=scopeOf(req,company);
    await showPdf(req,res,company,'Aegis Link · Shift Review',async c=>{
      await requireSite(c,company,scope.site);
      const data=await reviewDetails(c,scope,MAX_RECORDS,0,MAX_ACTIONS);
      if(data.moreRecords)throw workspaceError(413,'WORKSPACE_PDF_LIMIT');
      const remaining=MAX_ACTIONS-data.notes.length-data.revisions.length;
      if(data.moreActions||remaining<0)throw workspaceError(413,'WORKSPACE_ACTION_LIMIT');
      const actions=await getActions(c,company,data.patrols.map(p=>p.history_id),remaining);
      if(actions.length>remaining)throw workspaceError(413,'WORKSPACE_ACTION_LIMIT');
      return reviewReport(data,actions);
    });
  }));
  app.post(reviewPath,...route(async(req,res,company)=>{
    const scope=scopeOf(req,company),{revision,action,request_id:request,note} = req.body||{};
    if(typeof revision!=='string'||!REVISION.test(revision)||typeof request!=='string'||!UUID.test(request)||
      !['note','completed'].includes(action)||(note!=null&&(typeof note!=='string'||note.length>2000))||
      (action==='note'&&!note?.trim()))throw workspaceError(400,'INVALID_REVIEW_ACTION');
    const client=await connectBounded(pool);
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout='5s';SET LOCAL lock_timeout='2s'");
      await requireSite(client,company,scope.site,true);
      const receipt=await writeReview(client,scope,{id:integer(req.auth.user_id),name:req.auth.full_name||req.auth.username||String(req.auth.user_id)},
        {revision,action,request,note:note?.trim()||null});
      await client.query('COMMIT');
      res.json({status:'ok',receipt});
    } catch (error) {
      await client.query('ROLLBACK').catch(()=>{});
      throw error;
    } finally {client.release();}
  },'guards.manage'));

  const assignmentPath=root+'/assignments/:site/:day';
  app.get(assignmentPath,...route(async(req,res,company)=>{
    const site=integer(req.params.site),day=dayOf(req.params.day),offset=offsetOf(req.query.offset,integer);
    const data=await readOnly(pool,async c=>{
      await requireSite(c,company,site);
      return assignmentDetails(c,company,site,day,PAGE_SIZE,offset);
    },true);
    res.json({status:'ok',...data});
  }));
  app.get(assignmentPath+'/pdf',...route(async(req,res,company)=>{
    const site=integer(req.params.site),day=dayOf(req.params.day);
    await showPdf(req,res,company,'Aegis Link · Assignment Investigation',async c=>{
      await requireSite(c,company,site);
      const {rows:[siteInfo]}=await c.query('SELECT name FROM sites WHERE company_id=$1 AND id=$2',[company,site]);
      const data=await assignmentDetails(c,company,site,day,MAX_RECORDS,0,MAX_ACTIONS);
      if(data.moreRecords||data.items.some(item=>item.candidates_more))throw workspaceError(413,'WORKSPACE_PDF_LIMIT');
      if(data.moreActions||data.history.length+data.corrections.length>MAX_ACTIONS)throw workspaceError(413,'WORKSPACE_ACTION_LIMIT');
      return assignmentReport(data,day,siteInfo.name);
    });
  }));
}

module.exports={registerGuardWorkspaceRoutes};
