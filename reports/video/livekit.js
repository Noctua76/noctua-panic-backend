'use strict';
const {AccessToken,RoomServiceClient,TrackSource}=require('livekit-server-sdk');
const {fail}=require('./contract');
function createLiveKitProvider({env=process.env,Token=AccessToken,Client=RoomServiceClient}={}){
 const url=env.LIVEKIT_URL,key=env.LIVEKIT_API_KEY,secret=env.LIVEKIT_API_SECRET;if(!url||!key||!secret)fail('VIDEO_LIVE_UNCONFIGURED',503);let endpoint;try{endpoint=new URL(url);}catch{fail('VIDEO_LIVE_CONFIGURATION',503);}if(endpoint.protocol!=='wss:'||endpoint.username||endpoint.password)fail('VIDEO_LIVE_CONFIGURATION',503);
 const cloud=endpoint.hostname.endsWith('.livekit.cloud');if(!cloud&&env.LIVEKIT_ALLOW_SELF_HOSTED!=='true')fail('VIDEO_LIVE_CLOUD_REQUIRED',503);
 const client=new Client(url.replace(/^wss:/,'https:'),key,secret,{requestTimeout:5,failover:false});
 const room=c=>'aegis-video-'+(c.live_room_id||c.id);
 return Object.freeze({provider:'livekit',url,cloud,
  async readiness(){try{await client.listRooms([]);return true;}catch{fail('VIDEO_LIVE_UNAVAILABLE',503);}},
  async token(capture,identity,publish){const t=new Token(key,secret,{identity,ttl:30});t.addGrant({room:room(capture),roomJoin:true,canPublish:publish,canPublishSources:publish?[TrackSource.CAMERA,...(capture.audio_allowed&&capture.audio_requested?[TrackSource.MICROPHONE]:[])]:[],canSubscribe:!publish||capture.voice_allowed===true,canPublishData:false,canUpdateOwnMetadata:false,roomAdmin:false,roomList:false,roomCreate:false,roomRecord:false});return t.toJwt();},
  async ensureRoom(c){try{await client.createRoom({name:room(c),emptyTimeout:15,departureTimeout:5,maxParticipants:4});}catch(e){if(e.code!=='already_exists'&&e.status!==409)fail('VIDEO_LIVE_UNAVAILABLE',503);}},
  async publisherPresent(c){try{const p=await client.getParticipant(room(c),'publisher-'+c.id);return p.tracks?.some(t=>t.type===1&&t.source===1&&!t.muted)===true;}catch(e){if(['not_found','NOT_FOUND'].includes(e.code)||e.status===404)return false;fail('VIDEO_LIVE_UNAVAILABLE',503);}},
  async viewerReceiving(c,identity,sid){try{const [viewer,publisher]=await Promise.all([client.getParticipant(room(c),identity),client.getParticipant(room(c),'publisher-'+c.id)]);return viewer.identity===identity&&publisher.tracks?.some(t=>t.sid===sid&&t.type===1&&t.source===1&&!t.muted)===true;}catch{fail('VIDEO_FRAME_SOURCE_UNCONFIRMED',409);}},
  async setTalk(c,identity,enabled){try{const p=await client.updateParticipant(room(c),identity,{permission:{canSubscribe:true,canPublish:enabled,canPublishSources:enabled?[TrackSource.MICROPHONE]:[],canPublishData:false,canUpdateMetadata:false}});if(p.permission?.canPublish!==enabled)fail('VIDEO_TALK_UNCONFIRMED',503);}catch(e){if(!enabled&&(['not_found','NOT_FOUND'].includes(e.code)||e.status===404))return;fail('VIDEO_TALK_UNAVAILABLE',503);}},
  async remove(c,identity){try{await client.removeParticipant(room(c),identity,{revokeTokenTs:BigInt(Math.floor(Date.now()/1000)+2)});}catch(e){if(!['not_found','NOT_FOUND'].includes(e.code)&&e.status!==404)fail('VIDEO_LIVE_UNAVAILABLE',503);}},
  async close(c){try{await client.removeParticipant(room(c),'publisher-'+c.id,{revokeTokenTs:BigInt(Math.floor(Date.now()/1000)+2)});}catch(e){if(!['not_found','NOT_FOUND'].includes(e.code)&&e.status!==404)fail('VIDEO_LIVE_UNAVAILABLE',503);}try{await client.deleteRoom(room(c));}catch(e){if(!['not_found','NOT_FOUND'].includes(e.code)&&e.status!==404)fail('VIDEO_LIVE_UNAVAILABLE',503);}},
 });
}
module.exports={createLiveKitProvider};
