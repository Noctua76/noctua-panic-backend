'use strict';
const {promisify}=require('node:util'),{execFile}=require('node:child_process'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {fail}=require('./contract');const run=promisify(execFile);
async function validateVideo(buffer,capture,{probe=process.env.FFPROBE_PATH||'ffprobe'}={}){
 if(buffer.length!==Number(capture.file_size)||crypto.createHash('sha256').update(buffer).digest('hex')!==capture.file_sha256)fail('VIDEO_HASH_MISMATCH',422);
 const mp4=buffer.length>12&&buffer.subarray(4,8).toString()==='ftyp',webm=buffer.length>4&&buffer.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]));
 if((capture.mime_type==='video/mp4'&&!mp4)||(capture.mime_type==='video/webm'&&!webm))fail('VIDEO_CONTAINER_INVALID',422);
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'aegis-video-'));try{const file=path.join(dir,'capture');await fs.writeFile(file,buffer,{mode:0o600});let raw;try{raw=await run(probe,['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm','-probesize','1048576','-analyzeduration','5000000','-show_entries','stream=codec_type,codec_name,width,height,duration:format=format_name,duration:packet=pts_time,duration_time','-of','json',file],{timeout:10000,maxBuffer:2*1024*1024});}catch{fail('VIDEO_MEDIA_INVALID',422);}let data;try{data=JSON.parse(raw.stdout);}catch{fail('VIDEO_MEDIA_INVALID',422);}const streams=data.streams||[],v=streams.filter(s=>s.codec_type==='video');const audio=streams.filter(s=>s.codec_type==='audio');const conversation=capture.mode==='LIVE'&&capture.voice_allowed===true;
 if(audio.length>1||streams.length!==v.length+audio.length||
   (audio.length&&(!(conversation||(capture.audio_allowed&&capture.audio_requested))||
    !['aac','opus','vorbis'].includes(audio[0].codec_name))))fail('VIDEO_AUDIO_NOT_ALLOWED',422);
 const failedBeforeReady=!capture.voice_recording_ever_ready&&capture.audio_interruptions?.some(gap=>gap.reason==='MIXER'&&gap.start_ms===0);
 if(conversation&&!audio.length&&!failedBeforeReady)fail('VIDEO_CONVERSATION_AUDIO_MISSING',422);
 if(v.length!==1||!['h264','vp8','vp9'].includes(v[0].codec_name)||!v[0].width||!v[0].height||v[0].width*v[0].height>1920*1080)fail('VIDEO_VIDEO_ONLY_REQUIRED',422);
 const packets=(data.packets||[]).filter(p=>Number.isFinite(Number(p.pts_time)));const starts=packets.map(p=>Number(p.pts_time)),ends=packets.map(p=>Number(p.pts_time)+Number(p.duration_time||0));const duration=packets.length?Math.max(...ends)-Math.min(...starts):Number(data.format?.duration||v[0].duration);if(!Number.isFinite(duration)||duration<=0||duration>Number(capture.max_duration_seconds)+1)fail('VIDEO_DURATION_LIMIT',422);return{durationSeconds:duration,width:v[0].width,height:v[0].height,hasAudio:audio.length===1};
 }finally{await fs.rm(dir,{recursive:true,force:true});}
}
module.exports={validateVideo};
