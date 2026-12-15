'use strict';

const {fail}=require('./contract');

function voiceReady(c){
 return c.voice_allowed===true&&c.voice_recording_ready===true&&c.recording_state==='RECORDING'&&
  c.connection_state==='CONNECTED'&&Date.now()-new Date(c.last_heartbeat_at)<15000;
}

function readAudioInterruptions(value,maxDurationSeconds){
 if(!Array.isArray(value)||value.length>16)fail('VIDEO_AUDIO_INTERRUPTION_INVALID');
 const limit=maxDurationSeconds*1000;
 const validOffset=offset=>Number.isSafeInteger(offset)&&offset>=0&&offset<=limit;
 return value.map(gap=>{
  if(!gap||typeof gap!=='object')fail('VIDEO_AUDIO_INTERRUPTION_INVALID');
  const {reason,start_ms,end_ms}=gap;
  if(!['NETWORK','MIXER'].includes(reason)||!validOffset(start_ms)||
    (end_ms!==null&&(!validOffset(end_ms)||end_ms<start_ms)))fail('VIDEO_AUDIO_INTERRUPTION_INVALID');
  return {reason,start_ms,end_ms};
 });
}

function mergeAudioInterruptions(previous,received){
 const key=gap=>gap.reason+':'+gap.start_ms;
 const merged=new Map(previous.map(gap=>[key(gap),gap]));
 for(const gap of received){
  const prior=merged.get(key(gap));
  const end=prior?.end_ms;
  const coalesced=gap.reason==='NETWORK'&&previous.filter(item=>item.reason==='NETWORK').length===15;
  if(end!=null&&gap.end_ms===null&&!coalesced)continue;
  merged.set(key(gap),end!=null&&gap.end_ms!==null?{...gap,end_ms:Math.max(end,gap.end_ms)}:gap);
 }
 if(merged.size>16)fail('VIDEO_AUDIO_INTERRUPTION_INVALID');
 return [...merged.values()].sort((a,b)=>a.start_ms-b.start_ms);
}

module.exports={voiceReady,readAudioInterruptions,mergeAudioInterruptions};
