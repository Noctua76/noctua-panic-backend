const { readOnly } = require("./guard-operational");
const { analyticsRoute, analyticsError } = require("./site-analytics-access");

// Canonical receipts establish precise instants. Legacy timestamps are counted
// by their stored date, explicitly flagged; they cannot establish durations.
const INCIDENT_DATE = (alias, tz) => `COALESCE(
  (guard_ops_source_time('incident','trigger_time',to_jsonb(${alias})->>'trigger_time',${alias}.id::text) AT TIME ZONE ${tz})::date,
  ${alias}.trigger_time::date)`;

async function loadSiteAnalyticsIncidents(pool, companyId, siteId, days, {includeEvidence=false}={}) {
  const data = await readOnly(pool, async client => {
    const { rows: sites } = await client.query(`
      SELECT s.id,s.name,COALESCE(NULLIF(c.timezone,''),'Europe/Athens') AS timezone
      FROM sites s JOIN companies c ON c.id=s.company_id
      WHERE s.company_id=$1 AND s.id=$2 AND s.status='active'
    `, [companyId,siteId]);
    if (!sites.length) return null;
    const site=sites[0];
    const { rows } = await client.query(`
      WITH source AS MATERIALIZED (
        SELECT i.id,i.incident_ref,i.status,i.trigger_time,i.priority,
          ${INCIDENT_DATE("i","$4") } AS day,
          guard_ops_source_time('incident','trigger_time',to_jsonb(i)->>'trigger_time',i.id::text) AS started,
          guard_ops_source_time('incident','resolved_time',to_jsonb(i)->>'resolved_time',i.id::text) AS ended
        FROM incidents i WHERE i.company_id=$1 AND i.site_id=$2
          AND (i.trigger_time IS NULL OR i.trigger_time >= ((NOW() AT TIME ZONE $4)::date-($3::int+1))::timestamp)
      )
      SELECT s.*, TO_CHAR(s.day,'YYYY-MM-DD') AS date,
        (SELECT MIN(h.acknowledged_at) FROM guard_operational_history h
           WHERE h.company_id=$1 AND h.site_id=$2 AND h.incident_id=s.id
             AND h.reason_code='PANIC_OPEN' AND h.acknowledged_by IS NOT NULL
             AND h.acknowledged_at<=NOW()
             AND ((s.started IS NOT NULL AND h.acknowledged_at>=s.started)
               OR (s.started IS NULL AND (h.acknowledged_at AT TIME ZONE $4)::date>=s.day))) AS acknowledged_at
      FROM source s WHERE (s.day BETWEEN (NOW() AT TIME ZONE $4)::date-($3::int-1)
        AND (NOW() AT TIME ZONE $4)::date AND (s.started IS NULL OR s.started<=NOW()))
        OR s.day IS NULL ORDER BY s.id LIMIT 5001
    `,[companyId,siteId,days,site.timezone]);
    return {site,rows};
  },true);
  if(!data) throw analyticsError(404,"SITE_NOT_FOUND");
  if(data.rows.length>5000) throw analyticsError(413,"ANALYTICS_RANGE_TOO_LARGE");
  const valid=data.rows.filter(r=>r.date!==null);
  const avg=v=>v.length?Math.round(v.reduce((a,b)=>a+b,0)/v.length*10)/10:null;
  const ack=[],resolution=[],daily={};
  let acknowledged=0,resolved=0,legacy=0,high=0,unknownPriority=0;
  const now=Date.now();
  for(const row of valid){
    daily[row.date]=(daily[row.date]||0)+1;
    if(!row.started) legacy++;
    const priority=String(row.priority??'').trim().toLowerCase();
    if(['high','critical'].includes(priority)) high++;
    if(!['low','normal','medium','high','critical'].includes(priority)) unknownPriority++;
    if(row.acknowledged_at) {
      acknowledged++;
      if(row.started&&new Date(row.acknowledged_at)>=new Date(row.started)&&new Date(row.acknowledged_at)<=now)
        ack.push((new Date(row.acknowledged_at)-new Date(row.started))/60000);
    }
    if(row.status==='resolved'){resolved++;if(row.started&&row.ended&&new Date(row.ended)>=new Date(row.started)&&new Date(row.ended)<=now)resolution.push((new Date(row.ended)-new Date(row.started))/60000);}
  }
  return {status:"ok",site_id:data.site.id,site_name:data.site.name,timezone:data.site.timezone,days,
    recorded_incidents:valid.length,high_priority_incidents:high,acknowledged_incidents:acknowledged,resolved_incidents:resolved,
    unknown_priority_incidents:unknownPriority,legacy_calendar_date_incidents:legacy,unknown_trigger_time:data.rows.length-valid.length,
    unknown_resolution_time:resolved-resolution.length,unknown_acknowledgement_time:acknowledged-ack.length,acknowledgement_samples:ack.length,resolution_samples:resolution.length,
    average_acknowledgement_minutes:avg(ack),average_resolution_minutes:avg(resolution),
    acknowledgement_percent:valid.length?Math.round(acknowledged/valid.length*1000)/10:null,
    resolution_percent:valid.length?Math.round(resolved/valid.length*1000)/10:null,
    daily,
    ...(includeEvidence?{source_records:valid.map(row=>({incident_id:row.id,incident_ref:row.incident_ref,date:row.date,
      status:row.status,priority:row.priority,verified_trigger_time:Boolean(row.started),
      recorded_acknowledgement:Boolean(row.acknowledged_at),verified_resolution_time:Boolean(row.started&&row.ended&&new Date(row.ended)>=new Date(row.started)&&new Date(row.ended)<=now)}))}:{}),
    metric_basis:"incident_source_rows_legacy_dates_flagged",completeness:"not_guaranteed",updated_at:new Date().toISOString()};
}
function registerSiteAnalyticsIncidentRoutes({app,pool,requireAuth}) {
  app.get("/analytics/sites/:siteId/incidents",requireAuth,analyticsRoute(pool,loadSiteAnalyticsIncidents,false));
}
module.exports={registerSiteAnalyticsIncidentRoutes,loadSiteAnalyticsIncidents,INCIDENT_DATE};
