// Historical analytics only. No inferred attendance through login gaps.
const minutes=(ms)=>Math.round(ms/6000)/10;
const time=v=>v==null?NaN:new Date(v).getTime();
function merge(intervals){
 const out=[];
 for(const [a,b] of intervals.filter(([a,b])=>Number.isFinite(a)&&Number.isFinite(b)&&b>a).sort((a,b)=>a[0]-b[0])){
   const last=out.at(-1);if(last&&a<=last[1])last[1]=Math.max(last[1],b);else out.push([a,b]);
 }
 return out;
}
const length=intervals=>merge(intervals).reduce((n,[a,b])=>n+b-a,0);
const intersect=(a,b)=>a.flatMap(([s,e])=>b.map(([x,y])=>[Math.max(s,x),Math.min(e,y)]).filter(([x,y])=>y>x));
function historicalCoverage({schedules,sessions,periodStart,periodEnd}){
 const start=time(periodStart),end=time(periodEnd);
 const shifts=schedules.map(r=>[time(r.start_at),time(r.end_at)]).filter(([a,b])=>Number.isFinite(a)&&Number.isFinite(b)&&b>a&&a<end&&b>start);
 const windows=merge(shifts.map(([a,b])=>[Math.max(a,start),Math.min(b,end)]));
 const byGuard=new Map(),bySession=new Map();
 for(const r of sessions){
   const key=String(r.session_id);
   if(!bySession.has(key))bySession.set(key,[]);
   bySession.get(key).push(r);
 }
 let unknown=0;
 for(const rows of bySession.values()){
   const distinct=new Set(rows.map(r=>JSON.stringify([r.guard_id,time(r.source_started_at),time(r.source_ended_at),r.source_end_basis,r.resolution_reason])));
   const r=rows[0],a=time(r.source_started_at),b=time(r.source_ended_at);
   if(distinct.size!==1||r.guard_id==null||!Number.isFinite(a)||!Number.isFinite(b)||b<=a||r.source_end_basis!=="session_logout"||r.resolution_reason!=="session_ended"){unknown++;continue;}
   const key=String(r.guard_id);
   if(!byGuard.has(key))byGuard.set(key,[]);
   byGuard.get(key).push([a,b]);
 }
 const groups=[...byGuard.values()].map(merge);
 const required=length(windows),covered=length(intersect(windows,groups.flat()));
 let prolongations=0,prolongationMs=0,replacements=0,replacementMs=0,handoverSamples=0,onTimeHandovers=0;
 // Adjacent shifts only: report observed continuation and a distinct guard
 // arriving late. A same-guard reconnect is NOT a new replacement.
 const boundaries=[...new Set(shifts.map(([a])=>a).filter(a=>a>=start&&a<end&&shifts.some(([,b])=>b===a)))];
 for(const boundary of boundaries){
   const prev=groups.filter(g=>g.some(([a,b])=>a<boundary&&b>=boundary));
   if(prev.length!==1)continue;
   const continuing=prev[0];
   const nextEnd=Math.min(end,...shifts.filter(([a])=>a===boundary).map(([,b])=>b));
   // Same-guard reconnect within the existing 15-minute handover tolerance
   // is a candidate continuation; never fill the unobserved interval.
   const continuation=[];
   let reach=boundary;
   for(const [a,b] of continuing){
     if(b<=boundary)continue;
     if(a>=nextEnd||a>reach+15*60000)break;
     continuation.push([a,b]);reach=Math.max(reach,b);
   }
   const others=groups.filter(g=>g!==continuing).flat().filter(([a,b])=>b>boundary&&a<nextEnd);
   const replacement=others.length?Math.min(...others.map(([a])=>Math.max(boundary,a))):null;
   const until=replacement===null?nextEnd:replacement;
   const extra=length(intersect(continuation,[[boundary,until]]));
   if(extra>0){prolongations++;prolongationMs+=extra;}
   if(replacement!==null){handoverSamples++;if(replacement>boundary+15*60000){replacements++;replacementMs+=replacement-boundary;}else onTimeHandovers++;}
 }
 return {recorded_required_minutes:minutes(required),verified_required_covered_minutes:minutes(covered),
  unverified_required_minutes:minutes(Math.max(0,required-covered)),
  recorded_required_coverage_percent:required&&groups.length?Math.round(covered/required*1000)/10:null,
  recorded_required_shifts:shifts.length,unknown_required_windows:schedules.length-shifts.length,
  historical_unknown_sessions:unknown,observed_guards:groups.length,
  observed_continuations:prolongations,observed_continuation_minutes:minutes(prolongationMs),
  observed_handover_samples:handoverSamples,observed_handover_percent:handoverSamples?100*onTimeHandovers/handoverSamples:null,
  observed_late_replacements:replacements,observed_replacement_delay_minutes:minutes(replacementMs),
  coverage_basis:"verified_minutes_over_recorded_scheduled_windows_lower_bound",
  // Records cannot prove all requirements for the period or roster attribution.
  required_schedule_complete:false};
}

// Quality planning benchmark, not a labour-law rule or proof of actual rest.
function staffingQuality(config){
 const rules=config?.shift_rules?.shifts;
 const mode=config?.shift_rules?.schedule_mode||"daily";
 const assigned=config?.assigned_guards;
 if(!config||!["24_7","custom"].includes(config.coverage_type)||mode!=="daily"||
    !Number.isInteger(assigned)||assigned<0)return null;
 const valid=Array.isArray(rules)&&rules.length>0&&rules.length<=24&&
    rules.every(r=>r&&/^([01]\d|2[0-3]):[0-5]\d$/.test(r.start)&&/^([01]\d|2[0-3]):[0-5]\d$/.test(r.end)&&r.start!==r.end);
 const clock=s=>Number(s.slice(0,2))*60+Number(s.slice(3));
 const durations=valid?rules.map(r=>(clock(r.end)-clock(r.start)+1440)%1440):[];
 const intervals=valid?rules.flatMap(r=>{const a=clock(r.start),b=clock(r.end);return b>a?[[a,b]]:[[a,1440],[0,b]];}):[];
 const scheduled=length(intervals);
 const overlap=valid&&scheduled!==durations.reduce((n,d)=>n+d,0);
 const required=config.coverage_type==="24_7"?1440:valid&&!overlap?scheduled:null;
 if(!required)return null;
 const weekly=required*7/60;
 const capacity=Math.min(100,assigned*40/weekly*100);
 const design=valid&&!overlap&&scheduled===required?100*durations.reduce((n,d)=>n+Math.min(d,480),0)/required:null;
 return {weekly_required_hours:weekly,reference_weekly_hours_per_guard:40,reference_shift_hours:8,
   recommended_minimum_guards:Math.ceil(weekly/40),assigned_guards:assigned,
   staffing_capacity_percent:Math.round(capacity*10)/10,
   planned_shift_quality_percent:design===null?null:Math.round(design*10)/10,
   planned_extended_shifts:valid?durations.filter(d=>d>480).length:null,
   longest_planned_shift_hours:valid?Math.max(...durations)/60:null,
   staffing_quality_percent:design===null?null:Math.round(Math.min(design,capacity)*10)/10,
   coverage_configuration_consistent:valid&&!overlap&&scheduled===required};
}

// A complete denominator is only established when a dated configuration
// covers the whole period, is unchanged, and its exact expected windows
// agree with the generated schedule records. No current-rule backfill.
function requirementEvidence({history,schedules,localStart,localEnd,timezone,periodStart,periodEnd,inactive}){
 const first=history[0],start=time(periodStart),end=time(periodEnd);
 if(!first||time(first.observed_at)>start||history.some(h=>h.site_status!=="active")||inactive||timezone!=="Europe/Athens"){
   return {required_schedule_complete:false,historical_staffing_complete:false,minimum_assigned_guards:null,average_assigned_guards:null};
 }
 const staffing=history.every(h=>Number.isInteger(h.assigned_guards)&&h.assigned_guards>=0);
 let weighted=0;
 if(staffing)history.forEach((h,i)=>{weighted+=h.assigned_guards*Math.max(0,Math.min(end,time(history[i+1]?.observed_at)||end)-Math.max(start,time(h.observed_at)));});
 const quality=staffing?history.map(staffingQuality):[];
 const qualityComplete=staffing&&quality.every(q=>q&&q.staffing_quality_percent!==null);
 const staffingFields={historical_staffing_quality:qualityComplete?Math.min(...quality.map(q=>q.staffing_quality_percent)):null,
  historical_staffing_complete:staffing,minimum_assigned_guards:staffing?Math.min(...history.map(h=>h.assigned_guards)):null,
  average_assigned_guards:staffing&&end>start?Math.round(weighted/(end-start)*10)/10:null};
 const same=history.every(h=>JSON.stringify([h.shift_rules,h.coverage_type,h.required_shifts])===JSON.stringify([first.shift_rules,first.coverage_type,first.required_shifts]));
 const rules=first.shift_rules?.shifts;
 if(!same||!Array.isArray(rules)||!rules.length||rules.length>24||rules.length!==first.required_shifts||
    rules.some(r=>!r||!/^([01]\d|2[0-3]):[0-5]\d$/.test(r.start)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(r.end)||r.start===r.end)){
   return {...staffingFields,required_schedule_complete:false};
 }
 const a=time(localStart+"Z"),b=time(localEnd+"Z"),dayMs=86400000;
 if(!Number.isFinite(a)||!Number.isFinite(b)||b<=a||b-a>92*dayMs)return {...staffingFields,required_schedule_complete:false};
 const expected=new Set();
 for(let day=Math.floor(a/dayMs)*dayMs-dayMs;day<b;day+=dayMs){
   for(const rule of rules){
     const clock=s=>Number(s.slice(0,2))*3600000+Number(s.slice(3))*60000;
     const x=day+clock(rule.start),y=day+clock(rule.end)+(rule.end<rule.start?dayMs:0);
     if(x<b&&y>a)expected.add(x+":"+y);
   }
 }
 const actual=new Set(schedules.map(s=>time(s.local_start+"Z")+":"+time(s.local_end+"Z")));
 const windows=[...expected].map(x=>x.split(":").map(Number));
 const noOverlap=length(windows)===windows.reduce((n,[a,b])=>n+b-a,0)&&expected.size===windows.length;
 const configuration=staffingQuality(first);
 const complete=configuration?.coverage_configuration_consistent===true&&noOverlap&&expected.size>0&&actual.size===schedules.length&&actual.size===expected.size&&[...expected].every(k=>actual.has(k))&&schedules.every(s=>Number.isFinite(time(s.start_at))&&Number.isFinite(time(s.end_at)));
 return {...staffingFields,required_schedule_complete:complete};
}

function assess({coverage:c,punctuality:p,patrols:t,incidents:i,workload:w}){
 const groups=Object.values(t?.patrols||{});
 const final=groups.reduce((n,g)=>n+(g.known_final_outcomes||0),0);
 const unknown=groups.reduce((n,g)=>n+(g.unknown||0),0);
 const completed=groups.reduce((n,g)=>n+(g.completed||0),0);
 const patrolRate=t?.data_status==="fresh"&&final>=5&&unknown===0?100*completed/final:null;
 const punctual=Number.isFinite(p?.punctuality_percent)&&p.known_schedule_sessions>=5&&p.schedule_unknown===0?p.punctuality_percent:null;
 // Provisional team score, not an individual employee rating. Shift coverage
 // belongs to the site and is not charged to individual guards without a roster.
 const guardScore=punctual!==null&&patrolRate!==null?Math.round(.4*punctual+.6*patrolRate):null;
 const coverageRate=c?.required_schedule_complete===true&&c?.history_covers_selected_period===true&&
   Number.isFinite(c?.recorded_required_coverage_percent)&&c.historical_unknown_sessions===0
   ?c.recorded_required_coverage_percent:null;
 // No incident is an N/A response component, not a fabricated perfect response.
 const response=i?.recorded_incidents>0&&i.legacy_calendar_date_incidents===0&&i.unknown_trigger_time===0
   ? i.resolution_percent : null;
 const hasResponse=Number.isFinite(response);
 const incidentNA=i?.recorded_incidents===0&&i?.unknown_trigger_time===0;
 const handover=c?.observed_handover_samples>=5&&Number.isFinite(c.observed_handover_percent)?c.observed_handover_percent:null;
 // A historical staffing score is usable only when the dated staffing
 // evidence that supports it is complete and its visible summary fields are
 // available. This prevents a standalone percentage from being presented
 // while the same report shows the historical roster as No Data.
 const staffingEvidenceComplete=c?.historical_staffing_complete===true&&
  Number.isFinite(c?.minimum_assigned_guards)&&Number.isFinite(c?.average_assigned_guards);
 const staffing=staffingEvidenceComplete&&Number.isFinite(c?.historical_staffing_quality)
  ?c.historical_staffing_quality:null;
 // Expose the exact five inputs to the existing weighted site score.
 // Missing evidence is never converted into a numerical score or a green bar.
 const components=[
  {key:"shift_coverage",label:"Shift Coverage",value:coverageRate,weight:25},
  {key:"shift_handover",label:"Shift Handover",value:handover,weight:15},
  {key:"patrol_performance",label:"Patrol Performance",value:patrolRate,weight:25},
  {key:"staffing_quality",label:"Staffing Quality",value:staffing,weight:20},
  {key:"incident_management",label:"Incident Management",value:hasResponse?response:null,weight:15,not_applicable:incidentNA}
 ].map(component=>({...component,status:component.not_applicable?"not_applicable":component.value===null?"insufficient_data":"recorded",
  reason:component.not_applicable?"No recorded incidents":component.value===null?({
   shift_coverage:"Complete historical coverage evidence is missing",
   shift_handover:"At least five observed handovers are required",
   patrol_performance:"At least five known final patrol outcomes and no unknown outcomes are required",
   staffing_quality:"Dated staffing and shift settings are incomplete",
   incident_management:"Incident timing evidence is incomplete"
  })[component.key]:null}));
 const applicable=components.filter(component=>!component.not_applicable);
 const siteScore=applicable.every(component=>Number.isFinite(component.value))
  ? Math.round(applicable.reduce((n,component)=>n+component.weight*component.value,0)/applicable.reduce((n,component)=>n+component.weight,0)):null;
 const evidence=[];
 const priorities=[];
 const add=(code,label,observed)=>{evidence.push(code);priorities.push({code,label,observed});};
 const recorded=Number.isFinite(i?.recorded_incidents)?i.recorded_incidents:null;
 const high=Number.isFinite(i?.high_priority_incidents)?i.high_priority_incidents:null;
 if(recorded>0)evidence.push("recorded_incidents");
 if(c?.observed_late_replacements>0)add("late_replacements","Shift handover",c.observed_late_replacements);
 if(c?.observed_continuations>0)add("extended_shifts","Possible shift extensions",c.observed_continuations);
 if(p?.late>0)add("late_sessions","Shift punctuality",p.late);
 // Unverified time is a data-quality concern, not proof of absence.
 if(c?.required_schedule_complete===true&&c?.unverified_required_minutes>0)evidence.push("unverified_coverage");
 if(staffing!==null&&staffing<100)add("staffing_quality_below_reference","Historical staffing adequacy",staffing);
 const missed=groups.reduce((n,g)=>n+(g.missed||0),0);
 if(missed>0)add("missed_patrols","Patrol compliance",missed);
 const review=recorded>0&&priorities.length>0;
 const riskLevel=review?"elevated_review":recorded>0||priorities.length>0?"review_recommended":"not_established";
 const dataPriorities=components.filter(component=>component.status==="insufficient_data").map(component=>({key:component.key,label:component.label,reason:component.reason}));
 return {guard_performance_score:guardScore,site_performance_score:siteScore,shift_coverage_rate:coverageRate,
  site_risk_level:riskLevel,risk_review_required:review,
  risk_assessment:{level:riskLevel,recorded_incidents:recorded,high_priority_incidents:high,priorities,data_priorities:dataPriorities,
    basis:"Recorded incident exposure and observed operational weaknesses; review indicator, not a certified risk rating."},
  assessment_components:components,
  evidence,observed_punctuality_percent:punctual,observed_handover_percent:handover,observed_on_time_patrol_percent:patrolRate,
  score_status:siteScore===null?"insufficient_validated_evidence":"provisional_recorded_evidence",staffing_adequacy:staffing,
  guard_score_status:guardScore===null?"insufficient_data":"provisional_observed_team",
  incident_response_not_applicable:incidentNA,
  version:"evidence-v2"};
}
module.exports={historicalCoverage,requirementEvidence,assess,staffingQuality,merge,length};
