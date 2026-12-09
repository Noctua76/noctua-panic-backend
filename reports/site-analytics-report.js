const { assess } = require('../operations/site-analytics-performance');
const { analyticsScope, analyticsError, analyticsFailure } = require('../operations/site-analytics-access');
const { loadSiteAnalyticsOverview } = require('../operations/site-analytics');
const { loadSiteAnalyticsTrend } = require('../operations/site-analytics-trend');
const { loadSiteAnalyticsCoverage } = require('../operations/site-analytics-coverage');
const { loadSiteAnalyticsPunctuality } = require('../operations/site-analytics-punctuality');
const { loadSiteAnalyticsPatrols } = require('../operations/site-analytics-patrols');
const { loadSiteAnalyticsIncidents } = require('../operations/site-analytics-incidents');
const { loadSiteAnalyticsWorkload } = require('../operations/site-analytics-workload');
const { pdfShell, sendPdf } = require('./shift-reports');
const { exportAllowed, secureRenderer } = require('./guard-operational-report');

const LOADERS = { trend: loadSiteAnalyticsTrend, coverage: loadSiteAnalyticsCoverage,
  punctuality: loadSiteAnalyticsPunctuality, patrols: loadSiteAnalyticsPatrols,
  incidents: loadSiteAnalyticsIncidents, workload: loadSiteAnalyticsWorkload };
const escape = value => String(value ?? 'No Data').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const numeric = value => (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const fmt = (value, suffix = '') => numeric(value) === null ? 'No Data' : `${Number(value).toLocaleString('en-GB',{maximumFractionDigits:1})}${suffix}`;
const metric = (label, value, suffix) => `<tr><th>${escape(label)}</th><td>${escape(fmt(value, suffix))}</td></tr>`;
const statusLabel = value => ({unavailable:'No Data',recorded_history:'Recorded',partial_day:'Partial day',fresh:'Recorded',unknown:'No Data'}[value]||value||'No Data');
const panel = (title, rows, note = '', className = '') => `<section${className ? ` class="${className}"` : ''}><h2>${escape(title)}</h2><table>${rows.join('')}</table>${note ? `<p>${escape(note)}</p>` : ''}</section>`;
const SERIES = [['panic_incidents','Recorded incidents','#7c3aed'],['critical','Critical','#b91c1c'],['attention','Attention','#b45309'],['duty_sessions','Duty sessions','#15803d']];
function trendValue(point, key) { return point?.data_status === 'unavailable' && key!=='panic_incidents' ? null : numeric(point?.[key]); }
function chart(points) {
  const all = points.flatMap(p => SERIES.map(([k]) => trendValue(p,k)).filter(v => v !== null));
  if (!all.length) return '<p>No recorded historical observations for this period.</p>';
  const width=760, height=190, left=45, top=15, plotWidth=690, plotHeight=145;
  const max = Math.max(4, Math.ceil(Math.max(...all)/4)*4);
  const x=i=> left+(points.length===1?plotWidth/2:i*plotWidth/(points.length-1));
  const y=v=> top+plotHeight-v*plotHeight/max;
  let marks='';
  for(let i=0;i<=4;i++) {const t=max*i/4; marks+=`<line x1="${left}" x2="735" y1="${y(t)}" y2="${y(t)}" stroke="#cbd5e1"/><text x="36" y="${y(t)+4}" text-anchor="end" font-size="10">${t}</text>`;}
  for(const [key,label,color] of SERIES) {
    let previous=null;
    points.forEach((point,i)=>{const v=trendValue(point,key);if(v===null){previous=null;return;} const a=x(i),b=y(v);if(previous)marks+=`<line x1="${previous[0]}" y1="${previous[1]}" x2="${a}" y2="${b}" stroke="${color}" stroke-width="1.8"/>`;marks+=`<circle cx="${a}" cy="${b}" r="2.4" fill="${color}"/>`;previous=[a,b];});
  }
  points.forEach((p,i)=>{const step=Math.max(1,Math.ceil(points.length/6));if(i===points.length-1 || i%step===0&&points.length-1-i>=step)marks+=`<text x="${x(i)}" y="178" text-anchor="middle" font-size="10">${escape(String(p.date).slice(5))}</text>`;});
  return `<p>${SERIES.map(([,label,color])=>`<strong style="color:${color}">${label}</strong>`).join(' · ')}</p><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Recorded assessment starts by date">${marks}</svg>`;
}
function reportHtml({ companyId, site, days, overviewAt, data, generatedAt }) {
  const t=data.trend,c=data.coverage,p=data.punctuality,i=data.incidents,w=data.workload, patrol=data.patrols;
  const points=t.points;
  if (!Array.isArray(points) || points.length !== days || points.length > 90) throw analyticsError(503,'ANALYTICS_REPORT_INCOMPLETE');
  const meta=`<div class="pdf-meta"><strong>Company ID:</strong> ${escape(companyId)} · <strong>Site:</strong> ${escape(site.site_name)} (${escape(site.site_code)})<br><strong>Period:</strong> ${days} calendar days · ${escape(points[0]?.date)} – ${escape(points.at(-1)?.date)} · ${escape(t.timezone)}<br><strong>Generated UTC:</strong> ${escape(generatedAt)}<br>Independent read-only metric snapshots; not an atomic snapshot. Historical completeness is not guaranteed.</div>`;
  const score=assess(data);
    const current=panel('Operational performance overview',[metric('Assigned guards',site.assigned_guards),metric('Guard Performance Score',score.guard_performance_score,'/100'),metric('Shift Coverage Rate',score.shift_coverage_rate,'%'),metric('Total incidents',i.recorded_incidents),metric('Site Operational Performance Score',score.site_performance_score,'/100'),metric('Minimum historically assigned guards',c.minimum_assigned_guards),metric('Average historically assigned guards',c.average_assigned_guards),metric('Staffing Adequacy',score.staffing_adequacy,'%')],'Provisional team score: 40% session punctuality and 60% on-time patrols; site score: 25% coverage, 15% handover punctuality, 25% on-time patrols, 20% historical staffing quality and 15% incident resolution (not applicable if no incidents). Full coverage rate requires complete historical requirements; partial recorded coverage is reported separately. Missing data is not zero.');
  const risk=score.risk_assessment;
  const riskLabel={elevated_review:"Elevated",review_recommended:"Review Recommended",not_established:"Not Established"}[risk.level];
  const assessment=panel('Site Operational Assessment',[
    metric('Site Performance Score',score.site_performance_score,'/100'),
    ...score.assessment_components.map(component=>component.status==='not_applicable'
      ? `<tr><th>${escape(component.label)}</th><td>Not Applicable</td></tr>`
      :metric(component.label,component.value,'/100'))
  ],'Site Risk Level: '+riskLabel+'. Recorded incidents: '+fmt(risk.recorded_incidents)+'. High/critical priority: '+fmt(risk.high_priority_incidents)+'. Assessment priorities: '+(risk.priorities.map(p=>p.label).join(', ')||'None established')+'. Operational review indicator, not a certified risk rating. Missing data is not zero. Panic Alerts do not penalize guards for raising an alert.');
  const trend=`<section class="report-trend"><h2>Operational trends</h2>${chart(points)}<p>Recorded incidents are counted by date. Critical, Attention and Duty Sessions count operational assessment records, not separate incidents. Zero means no records counted; No Data means history is unavailable. The current day may be incomplete.</p><table><thead><tr><th>Date</th><th>Recorded incidents</th><th>Critical</th><th>Attention</th><th>Duty sessions</th><th>Data status</th></tr></thead><tbody>${points.map(row=>`<tr><td>${escape(row.date)}</td>${SERIES.map(([key])=>`<td>${escape(fmt(trendValue(row,key)))}</td>`).join('')}<td>${escape(statusLabel(row.data_status))}</td></tr>`).join('')}</tbody></table></section>`;
  const design=c.current_staffing_design||{};
  const sections=[panel('Staffing design - Settings reference',[metric('Required weekly hours',design.weekly_required_hours,' h'),metric('Recommended minimum guards (8h x 5 days)',design.recommended_minimum_guards),metric('Staffing capacity',design.staffing_capacity_percent,'%'),metric('Planned shift quality',design.planned_shift_quality_percent,'%'),metric('Planned shifts over 8 hours',design.planned_extended_shifts),metric('Longest planned shift',design.longest_planned_shift_hours,' h')],'This section evaluates the current staffing and shift configuration, regardless of the selected date range. An 8-hour shift and 40-hour week are planning benchmarks, not proof of actual rest or legal compliance.','report-keep-together'),panel('Shift coverage',[metric('Verified coverage (recorded hours only)',c.recorded_required_coverage_percent,'%'),metric('Verified sessions',c.verified_sessions),metric('Unknown sessions',c.unknown_sessions),metric('Recorded required minutes',c.recorded_required_minutes),metric('Verified required covered minutes',c.verified_required_covered_minutes),metric('Unverified required minutes (not confirmed gaps)',c.unverified_required_minutes),metric('Observed shift continuations',c.observed_continuations),metric('Observed continuation minutes',c.observed_continuation_minutes),metric('Observed handover punctuality',c.observed_handover_percent,'%'),metric('Observed late replacements',c.observed_late_replacements),metric('Observed replacement delay',c.observed_replacement_delay_minutes,' min')],'Only verified records are counted. Unverified time is not a confirmed gap in physical coverage. Possible shift extensions do not prove a replacement was late.'),
    panel('Shift punctuality',[metric('Recorded sessions',p.total_recorded_sessions),metric('Known schedules',p.known_schedule_sessions),metric('Punctuality',p.punctuality_percent,'%'),metric('Early',p.early),metric('On time',p.on_time),metric('Within tolerance',p.within_tolerance),metric('Late',p.late),metric('Continuation candidates excluded',p.continuation_candidates),metric('Unknown schedule',p.schedule_unknown),metric('Average lateness',p.average_late_minutes,' min'),metric('Tolerance',p.tolerance_minutes,' min')],'Measures recorded Web App session start against the scheduled start, not physical arrival. Only sessions with known schedules are included.'),
    panel('Incident performance',[metric('Total recorded incidents',i.recorded_incidents),metric('High/critical priority',i.high_priority_incidents),metric('Unknown priority',i.unknown_priority_incidents),metric('Records with date only (no verified time)',i.legacy_calendar_date_incidents),metric('Acknowledged',i.acknowledged_incidents),metric('Resolved',i.resolved_incidents),metric('Average time to acknowledge',i.average_acknowledgement_minutes,' min'),metric('Average time to resolve',i.average_resolution_minutes,' min'),metric('Acknowledgement samples',i.acknowledgement_samples),metric('Resolution samples',i.resolution_samples)],'Acknowledgement means an authorized user marked the alert as seen. Average times require verified start and end times. Test notifications are not incidents; a real Panic Alert used as a test is still an incident record.'),
    panel('Guard workload',[metric('Verified completed sessions',w.verified_sessions),metric('Unknown sessions',w.unknown_sessions),metric('Recorded guards',w.recorded_guards),metric('Verified hours',w.verified_guard_hours,' h'),metric('Longest verified session',w.longest_shift_minutes,' min'),metric('Shortest recorded same-site gap',w.shortest_recorded_gap_minutes,' min'),metric('Minimum historically assigned guards',c.minimum_assigned_guards),metric('Average historically assigned guards',c.average_assigned_guards)],'Recorded workload does not prove fatigue or rest outside the site. Historical staffing quality uses the lowest observed capacity and planned shift quality; actual rest is not established.')];
  const patrolTable=['recurring','manual','random'].map(type=>{const g=patrol.patrols?.[type]||{};return `<tr><th>${type}</th>${['total','completed','completed_late','missed','pending','unknown','known_final_outcomes','completion_percent'].map(k=>`<td>${escape(fmt(g[k],k==='completion_percent'?'%':''))}</td>`).join('')}</tr>`;}).join('');
  const patrolSection=`<section class="report-patrols"><h2>Patrol performance</h2><p>Assessment status: ${escape(statusLabel(patrol.data_status))}. Rates use known final outcomes only; pending and unknown are excluded. Unknown does not mean missed.</p><table><thead><tr>${['Type','Recorded','Completed','Late','Missed','Pending','Unknown','Known final','Verified Completion Rate'].map(s=>`<th>${s}</th>`).join('')}</tr></thead><tbody>${patrolTable}</tbody></table></section>`;
    const snapshots = `<section class="report-provenance"><h2>Metric provenance (UTC)</h2><ul><li>Overview: ${escape(overviewAt)}</li>${Object.entries(data).map(([key,v])=>`<li>${escape(key)}: ${escape(v.updated_at)} · ${escape(v.metric_basis||v.coverage_scope||'recorded data')}</li>`).join('')}</ul></section>`;
    const reportStyles = `<style>
    .site-report section { margin: 14px 0; }
    .site-report h2 { font-size: 15px; color: #172d4d; break-after: avoid; page-break-after: avoid; }
    .site-report .pdf-meta { border-left: 4px solid #2563eb; background: #f0f5ff; }
    .site-report table { font-size: 10px; }
    .site-report thead { display: table-header-group; }
    .site-report thead th { background: #1e3a5f; color: #fff; }
    .site-report tr { break-inside: avoid; page-break-inside: avoid; }
    .site-report tr:nth-child(even) td { background: #f5f8fc; }
    .site-report p { line-height: 1.45; }
    .site-report svg { display: block; max-height: 195px; break-inside: avoid; }
        .site-report th, .site-report td { padding: 4px 5px; }
    .site-report .report-keep-together, .site-report .report-patrols, .site-report .report-provenance { break-inside: avoid; page-break-inside: avoid; }
    .site-report .report-trend table { font-size: 8.5px; }
    .site-report .report-trend th, .site-report .report-trend td { padding: 3px 4px; }
    .site-report .report-provenance ul { columns: 2; column-gap: 24px; }
    .site-report .report-provenance li { break-inside: avoid; }
  </style>`;
  const content = `<main class="site-report">${meta}${assessment}${current}${sections.join('')}${patrolSection}${trend}${snapshots}</main>`;
  return pdfShell('Aegis Link · Site Operational Analytics', `${reportStyles}${content}`).replace('<head>',`<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`);
}
function registerSiteAnalyticsReportRoutes({app,pool,requireAuth,puppeteer,send=sendPdf}) {
  let running=0;
  app.get('/analytics/sites/:siteId/report/pdf',requireAuth,async(req,res)=>{
    res.set('Cache-Control','private, no-store');
    let admitted=false;
    try {
      const {companyId,siteId,days}=analyticsScope(req);
      if(!exportAllowed(req.auth))throw analyticsError(403,'EXPORT_NOT_ALLOWED');
      const disposition=req.query.disposition??'attachment';
      if(!['inline','attachment'].includes(disposition))throw analyticsError(400,'INVALID_REPORT_DISPOSITION');
      if(running>=1)throw analyticsError(429,'EXPORT_BUSY'); running++;admitted=true;
      const deadline=Date.now()+35000;
      const overview=await loadSiteAnalyticsOverview(pool,companyId,siteId,days);
      const site=overview.sites[0];if(!site)throw analyticsError(404,'SITE_NOT_FOUND');
      const data={};
      for(const [name,load] of Object.entries(LOADERS)) {
        if(Date.now()>deadline||res.destroyed)throw analyticsError(503,'EXPORT_DATABASE_DEADLINE');
        const value=await load(pool,companyId,siteId,days);
        if(String(value.site_id)!==String(siteId)||value.days!==days||value.site_name!==site.site_name)throw analyticsError(503,'ANALYTICS_REPORT_SCOPE_CHANGED');
        if(data.trend && value.timezone!==data.trend.timezone)throw analyticsError(503,'ANALYTICS_REPORT_SCOPE_CHANGED');
        data[name]=value;
      }
      if(Date.now()>deadline||res.destroyed)throw analyticsError(503,'EXPORT_DATABASE_DEADLINE');
      const final=await loadSiteAnalyticsOverview(pool,companyId,siteId,days);
      if(!final.sites.length||final.sites[0].site_name!==site.site_name)throw analyticsError(404,'SITE_NOT_FOUND');
      const html=reportHtml({companyId,site,days,overviewAt:overview.updated_at,data,generatedAt:new Date().toISOString()});
      if(Buffer.byteLength(html,'utf8')>2*1024*1024)throw analyticsError(413,'EXPORT_DOCUMENT_LIMIT');
      if(res.destroyed)return;
      return await send(res,secureRenderer(puppeteer||require('puppeteer')),html,`Aegis-Link-Site-${siteId}-${days}Days.pdf`,disposition);
    }catch(error){return analyticsFailure(res,error);}finally{if(admitted)running--;}
  });
}
module.exports={registerSiteAnalyticsReportRoutes,reportHtml};
