const {readOnly}=require('../operations/guard-operational');
const {shiftPunctuality}=require('../operations/guard-shift-punctuality');
const {pdfShell,sendPdf,BULK_PDF_MAX_REPORTS}=require('./shift-reports');
const MAX_RECORDS=BULK_PDF_MAX_REPORTS,MAX_ACTIONS=2000,MAX_HTML_BYTES=2*1024*1024;
const fail=(status,code)=>Object.assign(new Error(code),{status,code});
const escape=value=>String(value??'Unknown').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function exportAllowed(auth){return !!auth&&(auth.is_system_owner===true||auth.permissions?.includes('exports.view'))&&auth.access_mode!=='read_only'&&!(auth.tenant_context_active&&!auth.tenant_context_can_mutate);}
function reportHtml({rows,actions,company,generatedAt,runtime,filters,technical}){
 let zone=company.timezone||'Europe/Athens';try{new Intl.DateTimeFormat('en',{timeZone:zone});}catch{zone='UTC';}
 const date=value=>value&&Number.isFinite(Date.parse(value))?new Intl.DateTimeFormat('en-GB',{timeZone:zone,dateStyle:'medium',timeStyle:'medium'}).format(new Date(value)):'Unknown';
 const duration=seconds=>Number.isFinite(seconds)&&seconds>=0?`${Math.floor(seconds/3600)}h ${Math.floor(seconds%3600/60)}m ${Math.floor(seconds%60)}s`:'Unknown';
 const pair=(label,value)=>`<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`;
 const sourceSeconds=h=>h.source_started_at&&(h.source_ended_at||!h.ended_at)?(new Date(h.source_ended_at||generatedAt)-new Date(h.source_started_at))/1000:null;
 const fresh=runtime?.last_success_at&&!runtime.work_backlog&&new Date(generatedAt)-new Date(runtime.last_success_at)<=125000&&(!runtime.last_failure_at||runtime.last_failure_at<=runtime.last_success_at);
 const meta=`<div class="pdf-meta"><strong>Company:</strong> ${escape(company.name)} · ID ${escape(company.id)}<br><strong>Generated:</strong> ${escape(date(generatedAt))} (${escape(zone)})<br><strong>Applied filters:</strong> ${escape(Object.entries(filters).map(([k,v])=>`${k}: ${v}`).join(' · ')||'All authorized records')}<br><strong>Records:</strong> ${rows.length} · Maximum ${MAX_RECORDS}; exports never silently truncate.<br><strong>Operational assessment:</strong> ${fresh?'Fresh':'Not currently verified — recorded states may be stale'} · Last check ${escape(date(runtime?.last_success_at))}</div>`;
 const entries=rows.map(h=>{
  const list=actions.filter(a=>String(a.history_id)===String(h.id)),ack=list.find(a=>a.action==='acknowledged');
  const shift=h.source_type==='session'?shiftPunctuality(h):null;
  const shiftFields=shift?pair('Scheduled shift start',date(shift.scheduled_start))+pair('Actual shift start',date(shift.actual_start))+pair('Punctuality',shift.punctuality.replaceAll('_',' '))+pair('Recorded start deviation',shift.deviation_seconds===null?'Unknown':`${shift.deviation_seconds<0?'Early by':shift.deviation_seconds>0?'After scheduled start by':'On time'} ${duration(Math.abs(shift.deviation_seconds))}`)+pair('Existing tolerance',`${shift.tolerance_seconds}s`)+pair('Actual shift end',date(shift.actual_end)):'';
  const notes=list.filter(a=>a.action==='note').map(a=>`<li><strong>${escape(date(a.at))} · ${escape(a.actor_name||'Unknown administrator')}</strong><p class="message">${escape(a.note)}</p></li>`).join('');
  return `<section class="operational-record"><h2>${escape(h.guard_name)} · ${escape(h.site_name)}</h2><p><strong>${escape(h.description)}</strong> · ${escape(h.severity.toUpperCase())} · ${h.ended_at?'Completed assessment':'ACTIVE assessment at report generation'}</p><dl>${pair('Operational status',h.operational_state.replaceAll('_',' '))}${shiftFields}${pair('Source event start',date(h.source_started_at))}${pair('Source event end',date(h.source_ended_at))}${pair(h.source_ended_at?'Actual source duration':h.ended_at?'Actual source duration':'Time since source start',duration(sourceSeconds(h)))}${pair('Acknowledged',h.acknowledged_at?`${date(h.acknowledged_at)} · ${ack?.actor_name||'Unknown administrator'}${h.acknowledged_by?` (ID ${h.acknowledged_by})`:''}`:'No')}${pair('Resolution reason',h.resolution_reason||'Not recorded')}</dl>${shift?'<p>Recorded arrival deviation is not an active absence or an operational severity cause.</p>':''}<h3>Administrator notes</h3>${notes?`<ol>${notes}</ol>`:'<p>No recorded notes.</p>'}</section>`;
 }).join('');
 const appendix=technical?`<section class="appendix-title"><h2>Technical Details</h2>${rows.map(h=>`<article><h3>Record ${escape(h.id)} · ${escape(h.guard_name)}</h3><dl>${pair('Session / source / incident',`${h.session_id||'Unknown'} / ${h.source_type}:${h.source_key} / ${h.incident_id||'Unknown'}`)}${pair('Reason code',h.reason_code)}${pair('Backend observed',date(h.observed_at||h.started_at))}${pair('Assessment ended',date(h.ended_at))}${pair('Assessment duration',duration((new Date(h.ended_at||generatedAt)-new Date(h.started_at))/1000))}${pair('Source UTC start',h.source_started_at?new Date(h.source_started_at).toISOString():'Unknown')}${pair('Source UTC end',h.source_ended_at?new Date(h.source_ended_at).toISOString():'Unknown')}${pair('Source time basis',`${h.source_start_basis||'Unknown'} / ${h.source_end_basis||'Unknown'}`)}${pair('Outbox captured start / end',`${date(h.source_start_captured_at)} / ${date(h.source_end_captured_at)}`)}${pair('Schedule provenance',h.source_type==='session'?shiftPunctuality(h).schedule_basis:'Not applicable')}</dl><p>Backend assessment measures observation, not event duration or card visibility. Unknown values are not inferred.</p><ol>${actions.filter(a=>String(a.history_id)===String(h.id)).map(a=>`<li>${escape(date(a.at))} · ${escape(a.action)} · ${escape(a.actor_name||'Backend source monitor')} · ${escape(a.state||'')}<p class="message">${escape(a.note||'')}</p></li>`).join('')}</ol></article>`).join('')}</section>`:'';
 return pdfShell('Aegis Link · Guard Operational Report',`<style>.operational-record{margin:18px 0;padding:14px;border:1px solid #ccd5df;border-radius:6px;break-inside:avoid}dd{margin:0;overflow-wrap:anywhere}p,li{overflow-wrap:anywhere}h2{font-size:15px}h3{font-size:12px}article{break-inside:avoid}</style>${meta}${entries||'<p>No authorized records match the applied filters.</p>'}${appendix}`).replace('<head>','<head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">');
}
function secureRenderer(puppeteer){return {async launch(options){const browser=await puppeteer.launch({...options,timeout:15000});return {close:()=>browser.close(),async newPage(){const page=await browser.newPage();await page.setJavaScriptEnabled(false);await page.setRequestInterception(true);page.on('request',req=>/^(data:|about:)/.test(req.url())?req.continue():req.abort());return {setContent:(html,options)=>page.setContent(html,{...options,timeout:15000}),pdf:options=>page.pdf({...options,timeout:15000})};}};}};}
let running=0;
async function withOperationalExport(auth, fn) {
 if(!exportAllowed(auth))throw fail(403,'EXPORT_NOT_ALLOWED');
 if(running>=2)throw fail(429,'EXPORT_BUSY');
 running++;
 try{return await fn();}finally{running--;}
}
function registerGuardOperationalReports({app,pool,route,buildHistoryQuery,puppeteer,send=sendPdf}){
 const exportReport=(req,res,companyId)=>withOperationalExport(req.auth,async()=>{
  if(req.query.technical!==undefined&&!['true','false'].includes(req.query.technical))throw fail(400,'INVALID_TECHNICAL_OPTION');
   const single=req.params.id;
   const filters=Object.fromEntries(['guard','guard_id','site','site_id','session_id','incident_id','history_id','from','to','severity','state'].filter(k=>req.query[k]).map(k=>[k,req.query[k]]));
   if(single)filters.history_id=single;
   const data=await readOnly(pool,async c=>{
    const built=buildHistoryQuery(req.query,companyId,{limit:MAX_RECORDS,ignoreCursor:true,withActions:false,historyId:single});
    const result=await c.query(built.sql.replaceAll('clock_timestamp()','transaction_timestamp()'),built.params);
    if(result.rows.length>MAX_RECORDS)throw fail(413,'EXPORT_LIMIT_50_RECORDS_NARROW_FILTERS');
    if(single&&!result.rows.length)throw fail(404,'HISTORY_NOT_FOUND');
    const company=(await c.query("SELECT id,to_jsonb(companies)->>'name' AS name,to_jsonb(companies)->>'timezone' AS timezone,transaction_timestamp() AS generated_at FROM companies WHERE id=$1",[companyId])).rows[0];
    if(!company)throw fail(404,'COMPANY_NOT_FOUND');
    const actions=[],deadline=Date.now()+10000;
    // Existing (company_id,history_id,id) index bounds each ordered read. The
    // remaining total budget prevents LIMIT from hiding an upstream large sort.
    for(const row of result.rows){
     if(Date.now()>deadline)throw fail(503,'EXPORT_DATABASE_DEADLINE');
     const remaining=MAX_ACTIONS-actions.length;
     const page=(await c.query('SELECT id,history_id,action,at,actor_name,note,state FROM guard_operational_actions WHERE company_id=$1 AND history_id=$2 ORDER BY id LIMIT $3',[companyId,row.id,remaining+1])).rows;
     if(page.length>remaining)throw fail(413,'EXPORT_ACTION_LIMIT_NARROW_FILTERS');actions.push(...page);
    }
    const runtime=(await c.query('SELECT last_success_at,last_failure_at,work_backlog FROM guard_operational_runtime')).rows[0];
    return {rows:result.rows,actions,company,generatedAt:company.generated_at,runtime,filters,technical:req.query.technical==='true'};
   },true);
   const html=reportHtml(data);if(Buffer.byteLength(html,'utf8')>MAX_HTML_BYTES)throw fail(413,'EXPORT_DOCUMENT_LIMIT_NARROW_FILTERS');
   return await send(res,secureRenderer(puppeteer||require('puppeteer')),html,`Aegis-Link-Guard-Operational-${single||'History'}.pdf`,req.query.disposition==='inline'?'inline':'attachment');
 });
 app.get('/guards/operational/history/report/pdf',...route(exportReport));
 app.get('/guards/operational/history/:id/report/pdf',...route(exportReport));
}
module.exports={registerGuardOperationalReports,exportAllowed,reportHtml,secureRenderer,withOperationalExport,escape,MAX_RECORDS,MAX_ACTIONS,MAX_HTML_BYTES};
