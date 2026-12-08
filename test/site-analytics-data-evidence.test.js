const test=require("node:test");
const assert=require("node:assert/strict");
const {loadSiteAnalyticsIncidents}=require("../operations/site-analytics-incidents");
const {loadSiteAnalyticsPatrols}=require("../operations/site-analytics-patrols");

const mockPool=(rows,runtime)=>({async connect(){return {
 async query(sql,args){
   if(sql.includes("FROM sites s"))return {rows:[{id:3,name:"Example",timezone:"Europe/Athens"}]};
   if(sql.includes("FROM guard_operational_runtime"))return {rows:[runtime]};
   if(sql.includes("WITH source AS MATERIALIZED")||sql.includes("WITH candidates AS MATERIALIZED")){
     assert.deepEqual(args,[7,3,7,"Europe/Athens"]);return {rows};
   }
   assert.match(sql,/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/);return {rows:[]};
 },release(){}
};}});
test("case insensitive incident priorities, legacy acknowledgements and verified timing",async()=>{
 const started="2026-01-01T10:00:00Z",ended="2026-01-01T10:30:00Z";
 const rows=[
  {id:1,date:"2026-01-01",priority:" High ",status:"resolved",started,ended,acknowledged_at:"2026-01-01T10:05:00Z"},
  {id:2,date:"2026-01-01",priority:"CRITICAL",status:"resolved",started:null,ended:null,acknowledged_at:ended},
  {id:3,date:"2026-01-02",priority:null,status:"resolved",started,ended:"2099-01-01T00:00:00Z"},
  {id:4,date:null,priority:"High",status:"active"}
 ];
 const pool=mockPool(rows);
 const result=await loadSiteAnalyticsIncidents(pool,7,3,7);
 assert.equal(result.recorded_incidents,3);
 assert.equal(result.high_priority_incidents,2);
 assert.equal(result.unknown_priority_incidents,1);
 assert.equal(result.acknowledged_incidents,2);
 assert.equal(result.acknowledgement_samples,1);
 assert.equal(result.average_acknowledgement_minutes,5);
 assert.equal(result.resolution_samples,1);
 assert.equal(result.average_resolution_minutes,30);
 assert.equal(result.unknown_trigger_time,1);
 assert.equal(result.source_records,undefined);
 assert.equal((await loadSiteAnalyticsIncidents(pool,7,3,7,{includeEvidence:true})).source_records.length,3);
});
test("patrol unknown reasons and verified completion denominator reconcile",async()=>{
 const records=[
  {schedule_type:"recurring",outcome:"missed"},
  {schedule_type:"recurring",outcome:"unknown",unknown_reason:"owner_not_unique"},
  {schedule_type:"recurring",outcome:"unknown",unknown_reason:"assessment_incomplete"},
  {schedule_type:"random",outcome:"pending"}
 ];
 const fresh={checked_now:new Date(),last_success_at:new Date(),work_backlog:false};
 const result=await loadSiteAnalyticsPatrols(mockPool(records,fresh),7,3,7);
 const r=result.patrols.recurring;
 assert.equal(r.total,3);assert.equal(r.unknown,2);assert.equal(r.known_final_outcomes,1);assert.equal(r.completion_percent,0);
 assert.deepEqual(r.unknown_reasons,{owner_not_unique:1,assessment_incomplete:1});
 assert.equal(result.patrols.random.completion_percent,null);
 const stale=await loadSiteAnalyticsPatrols(mockPool(records,{...fresh,work_backlog:true}),7,3,7);
 assert.equal(stale.patrols.recurring.completion_percent,null);
 assert.deepEqual(stale.patrols.recurring.unknown_reasons,{assessment_not_current:3});
});
