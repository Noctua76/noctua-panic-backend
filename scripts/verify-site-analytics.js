// Owner-only, read-only reconciliation of existing metric sources.
// Run in the authorized backend environment: node scripts/verify-site-analytics.js COMPANY_ID SITE_ID 7
// No DB credentials, personal names, locations, or incident descriptions are printed.
const {Pool}=require("pg");
const {runtimeDatabaseOptions}=require("../security/database-tls");
const {loadSiteAnalyticsOverview}=require("../operations/site-analytics");
const {loadSiteAnalyticsIncidents}=require("../operations/site-analytics-incidents");
const {loadSiteAnalyticsPunctuality}=require("../operations/site-analytics-punctuality");
const {loadSiteAnalyticsPatrols}=require("../operations/site-analytics-patrols");
const {loadSiteAnalyticsTrend}=require("../operations/site-analytics-trend");

async function main(){
  const [company,site,period,...extra]=process.argv.slice(2);
  if(extra.length||!/^\d+$/.test(company||"")||!/^\d+$/.test(site||"")||
      !Number.isSafeInteger(Number(company))||!Number.isSafeInteger(Number(site))||
      Number(company)<=0||Number(site)<=0||!["7","30","90"].includes(period)){
    console.error("Usage: node scripts/verify-site-analytics.js COMPANY_ID SITE_ID 7|30|90");
    process.exitCode=1;return;
  }
  const args=[Number(company),Number(site),Number(period)];
  const pool=new Pool({...runtimeDatabaseOptions(process.env),max:1});
  try{
    const overview=await loadSiteAnalyticsOverview(pool,...args);
    if(overview.sites.length!==1)throw new Error("SITE_NOT_FOUND");
    const incidents=await loadSiteAnalyticsIncidents(pool,...args,{includeEvidence:true});
    const punctuality=await loadSiteAnalyticsPunctuality(pool,...args,{includeEvidence:true});
    const patrols=await loadSiteAnalyticsPatrols(pool,...args);
    const trend=await loadSiteAnalyticsTrend(pool,...args);
    console.log(JSON.stringify({company_id:args[0],site_id:args[1],days:args[2],
      generated_at:new Date().toISOString(),overview_incident_count:overview.sites[0].total_incidents,
      incidents,punctuality,patrols,attention_by_day:trend.points.map(({date,attention,attention_breakdown,data_status,panic_incidents})=>({date,attention,attention_breakdown,data_status,panic_incidents})),
      note:"Separate read-only snapshots, not proof of actual field activity. Compare incident references and session IDs with authorized operational records."},null,2));
  }finally{await pool.end();}
}
main().catch(error=>{console.error("ANALYTICS_VERIFICATION_FAILED",error.analyticsStatus||error.code||"UNKNOWN");process.exitCode=1;});
