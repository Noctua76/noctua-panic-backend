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

module.exports={voiceReady,readAudioInterruptions};
