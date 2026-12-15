'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),{execFileSync}=require('node:child_process');
const {validateVideo}=require('../reports/video/validate-media');
test('native ffprobe verifies optional audio only after explicit consent, actual duration and no fabricated metadata',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aegis-audio-'));
 try{const file=path.join(dir,'synthetic.webm');execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=blue:s=320x180:r=15','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','1','-c:v','libvpx','-c:a','libopus','-y',file]);const bytes=fs.readFileSync(file),c={file_size:bytes.length,file_sha256:crypto.createHash('sha256').update(bytes).digest('hex'),mime_type:'video/webm',max_duration_seconds:120,audio_allowed:true,audio_requested:true};
 const result=await validateVideo(bytes,c);assert.equal(result.hasAudio,true);assert.ok(result.durationSeconds>0.9&&result.durationSeconds<1.2);
 for(const field of ['audio_allowed','audio_requested'])await assert.rejects(validateVideo(bytes,{...c,[field]:false}),e=>e.code==='VIDEO_AUDIO_NOT_ALLOWED');
 const conversation={...c,mode:'LIVE',voice_allowed:true,audio_requested:false};
 assert.equal((await validateVideo(bytes,conversation)).hasAudio,true);
 await assert.rejects(validateVideo(bytes,{...conversation,mode:'RECORD'}),e=>e.code==='VIDEO_AUDIO_NOT_ALLOWED');
 const video=execFileSync('ffmpeg',['-v','error','-i',file,'-c:v','copy','-an','-f','webm','pipe:1']);
 const silent={...conversation,file_size:video.length,file_sha256:crypto.createHash('sha256').update(video).digest('hex')};
 await assert.rejects(validateVideo(video,silent),e=>e.code==='VIDEO_CONVERSATION_AUDIO_MISSING');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
