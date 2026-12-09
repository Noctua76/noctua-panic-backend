const test=require("node:test"),assert=require("node:assert/strict");
const {historicalCoverage,requirementEvidence,assess,staffingQuality}=require("../operations/site-analytics-performance");
const at=m=>new Date(Date.UTC(2026,11,6,0,m)).toISOString();
const sessions=(id,guard,a,b)=>({session_id:id,guard_id:guard,source_started_at:at(a),source_ended_at:at(b),source_end_basis:"session_logout",resolution_reason:"session_ended"});
const schedule=(a,b)=>({start_at:at(a),end_at:at(b)});
test("verified coverage includes never-logged-in scheduled windows without filling reconnect gaps",()=>{
 const result=historicalCoverage({schedules:[schedule(0,480),schedule(480,960),schedule(960,1440)],sessions:[sessions(1,1,0,495),sessions(2,1,498,540),sessions(3,2,540,960)],periodStart:at(0),periodEnd:at(1440)});
 assert.equal(result.recorded_required_minutes,1440);
 assert.equal(result.verified_required_covered_minutes,957);
 assert.equal(result.unverified_required_minutes,483);
 assert.equal(result.observed_continuations,1);
 assert.equal(result.observed_continuation_minutes,57);
 assert.equal(result.observed_late_replacements,1);
 assert.equal(result.observed_replacement_delay_minutes,60);
 assert.equal(result.required_schedule_complete,false);
});
test("overlaps do not double count; unknown/ambiguous sessions never establish coverage",()=>{
 const r=historicalCoverage({schedules:[schedule(0,120)],sessions:[sessions(1,1,0,100),sessions(2,2,20,120),sessions(3,3,0,120),sessions(3,4,0,120)],periodStart:at(0),periodEnd:at(120)});
 assert.equal(r.recorded_required_coverage_percent,100);
 assert.equal(r.historical_unknown_sessions,1);
});
test("missing evidence never becomes a zero coverage score",()=>{
 const r=historicalCoverage({schedules:[schedule(0,120)],sessions:[],periodStart:at(0),periodEnd:at(120)});
 assert.equal(r.recorded_required_coverage_percent,null);
 assert.equal(r.unverified_required_minutes,120);
 assert.equal(assess({coverage:r}).site_performance_score,null);
});
test("requirements must have a historical baseline; roster changes are captured without rewriting history",()=>{
 const rules={shifts:[{start:"00:00",end:"08:00"}]};
 const history=[{observed_at:at(-60),site_status:"active",coverage_type:"custom",shift_rules:rules,required_shifts:1,assigned_guards:4},
 {observed_at:at(240),site_status:"active",coverage_type:"custom",shift_rules:rules,required_shifts:1,assigned_guards:3}];
 const params={history,schedules:[{...schedule(0,480),local_start:"2026-12-06T00:00:00",local_end:"2026-12-06T08:00:00"}],localStart:"2026-12-06T00:00:00",localEnd:"2026-12-06T08:00:00",timezone:"Europe/Athens",periodStart:at(0),periodEnd:at(480)};
 const r=requirementEvidence(params);
 assert.equal(r.minimum_assigned_guards,3);assert.equal(r.average_assigned_guards,3.5);assert.equal(r.required_schedule_complete,true);
 assert.equal(requirementEvidence({...params,history:history.slice(1)}).required_schedule_complete,false);
 assert.equal(requirementEvidence({...params,schedules:[]}).required_schedule_complete,false);
 assert.equal(requirementEvidence({...params,history:[history[0],{...history[1],shift_rules:{shifts:[]}}]}).required_schedule_complete,false);
});
test("incident frequency elevates review with weaknesses but never directly penalizes guards",()=>{
 const coverage={required_schedule_complete:true,history_covers_selected_period:true,recorded_required_coverage_percent:95,historical_unknown_sessions:0,observed_late_replacements:1,observed_handover_samples:10,observed_handover_percent:80,historical_staffing_complete:true,minimum_assigned_guards:4,average_assigned_guards:4,historical_staffing_quality:90};
 const punctuality={punctuality_percent:80,known_schedule_sessions:10,schedule_unknown:0,late:2};
 const patrols={data_status:"fresh",patrols:{recurring:{known_final_outcomes:10,completed:9,unknown:0}}};
 const incidents={recorded_incidents:2,legacy_calendar_date_incidents:0,unknown_trigger_time:0,resolution_percent:100};
 const r=assess({coverage,punctuality,patrols,incidents});
 assert.equal(r.guard_performance_score,86);
 assert.equal(r.site_performance_score,91);
 assert.equal(r.risk_review_required,true);
 assert.equal(assess({coverage,punctuality,patrols,incidents:{...incidents,recorded_incidents:0}}).guard_performance_score,86);
 assert.equal(assess({coverage:{...coverage,required_schedule_complete:false},punctuality,patrols,incidents}).site_performance_score,null);
 assert.equal(assess({coverage,punctuality,patrols:{...patrols,data_status:"unknown"},incidents}).guard_performance_score,null);
});

test("24/7 with three guards requires 168 weekly hours and has 71.4% reference capacity",()=>{
 const config={coverage_type:"24_7",assigned_guards:3,shift_rules:{schedule_mode:"daily",shifts:[{start:"00:00",end:"08:00"},{start:"08:00",end:"16:00"},{start:"16:00",end:"00:00"}]}};
 const r=staffingQuality(config);
 assert.equal(r.weekly_required_hours,168);assert.equal(r.recommended_minimum_guards,5);
 assert.equal(r.staffing_capacity_percent,71.4);assert.equal(r.planned_shift_quality_percent,100);
 assert.equal(r.staffing_quality_percent,71.4);
 const custom=staffingQuality({...config,coverage_type:"custom",shift_rules:{shifts:[{start:"08:00",end:"20:00"}]}});
 assert.equal(custom.weekly_required_hours,84);assert.equal(custom.planned_shift_quality_percent,66.7);
 assert.equal(custom.staffing_quality_percent,66.7);
 assert.equal(staffingQuality({...config,shift_rules:{shifts:[{start:"08:00",end:"20:00"}]}}).coverage_configuration_consistent,false);
});

test("summary uses the exact weighted score inputs and never promotes incomplete data",()=>{
 const coverage={required_schedule_complete:true,history_covers_selected_period:true,recorded_required_coverage_percent:94,historical_unknown_sessions:0,observed_handover_samples:10,observed_handover_percent:72,historical_staffing_complete:true,minimum_assigned_guards:4,average_assigned_guards:4,historical_staffing_quality:95.2,observed_late_replacements:1};
 const punctuality={punctuality_percent:80,known_schedule_sessions:10,schedule_unknown:0,late:2};
 const patrols={data_status:"fresh",patrols:{recurring:{known_final_outcomes:20,completed:13,unknown:0,missed:7}}};
 const incidents={recorded_incidents:5,high_priority_incidents:2,legacy_calendar_date_incidents:0,unknown_trigger_time:0,resolution_percent:60};
 const r=assess({coverage,punctuality,patrols,incidents});
 assert.deepEqual(r.assessment_components.map(c=>c.value),[94,72,65,95.2,60]);
 assert.equal(r.site_performance_score,Math.round(94*.25+72*.15+65*.25+95.2*.2+60*.15));
 assert.equal(r.risk_assessment.level,"elevated_review");
 assert.equal(r.risk_assessment.high_priority_incidents,2);
 assert.ok(r.risk_assessment.priorities.some(x=>x.code==="missed_patrols"));
 const missing=assess({coverage:{...coverage,required_schedule_complete:false,historical_staffing_quality:null},punctuality,patrols,incidents});
 assert.equal(missing.site_performance_score,null);
 assert.equal(missing.assessment_components[0].status,"insufficient_data");
 assert.equal(missing.assessment_components[3].value,null);
 const contradictory=assess({coverage:{...coverage,historical_staffing_complete:false,minimum_assigned_guards:null,average_assigned_guards:null},punctuality,patrols,incidents});
 assert.equal(contradictory.assessment_components[3].value,null);
 assert.equal(contradictory.staffing_adequacy,null);
 const noIncidents=assess({coverage,punctuality,patrols,incidents:{recorded_incidents:0,unknown_trigger_time:0}});
 assert.equal(noIncidents.assessment_components[4].status,"not_applicable");
 assert.equal(noIncidents.site_performance_score,Math.round((94*.25+72*.15+65*.25+95.2*.2)/.85));
 assert.equal(noIncidents.guard_performance_score,r.guard_performance_score);
});
test("risk review is separate from scores and unknown coverage is not a confirmed weakness",()=>{
 const r=assess({coverage:{required_schedule_complete:true,unverified_required_minutes:200},incidents:{recorded_incidents:1,high_priority_incidents:1}});
 assert.equal(r.site_risk_level,"review_recommended");
 assert.deepEqual(r.risk_assessment.priorities,[]);
 assert.equal(r.site_performance_score,null);
 assert.equal(assess({}).site_risk_level,"not_established");
});
