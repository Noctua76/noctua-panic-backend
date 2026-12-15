'use strict';
const {admin}=require('./contract');
// One LISTEN connection per process, no media or operational data in the stream.
// Reconnect/poll always reads the durable authenticated pending-capture projection.
function createInboxHints(pool,logger){
 const clients=new Map();let db=null,connecting=null,retry=null,stopped=false;
 async function connect(){
  if(db||connecting||stopped)return;
  connecting=(async()=>{let candidate;try{
   candidate=await pool.connect();await candidate.query('LISTEN aegis_shift_video_inbox');db=candidate;
   db.on('notification',message=>{for(const res of clients.get(message.payload)||[])if(!res.destroyed&&!res.writableNeedDrain)res.write('event: refresh\ndata: {}\n\n');});
   db.once('error',()=>{db=null;candidate.release(true);schedule();});
  }catch{candidate?.release(true);logger.error('SHIFT_VIDEO_HINTS_RECOVERING');schedule();}finally{connecting=null;}})();
  await connecting;
 }
 function schedule(){if(!stopped&&!retry)retry=setTimeout(()=>{retry=null;void connect();},5000);retry?.unref?.();}
 return{
  async serve(req,res){
   let company;try{company=String(admin(req.auth,'live'));}catch(e){return res.status(e.statusCode||403).json({status:'error',code:e.code});}
   if([...clients.values()].reduce((n,s)=>n+s.size,0)>=200)return res.status(503).json({code:'VIDEO_HINT_CAPACITY'});
   await connect();
   res.status(200).set({'Content-Type':'text/event-stream','Cache-Control':'no-store, private','X-Accel-Buffering':'no'});res.flushHeaders();
   res.write('event: refresh\ndata: {}\n\n');
   if(!clients.has(company))clients.set(company,new Set());clients.get(company).add(res);
   const heartbeat=setInterval(()=>{if(!res.writableNeedDrain)res.write(': heartbeat\n\n');},20000);heartbeat.unref?.();
   const lifetime=setTimeout(()=>res.end(),30000);lifetime.unref?.();
   req.once('close',()=>{clearTimeout(lifetime);clearInterval(heartbeat);clients.get(company)?.delete(res);if(!clients.get(company)?.size)clients.delete(company);});
  },
  async stop(){stopped=true;clearTimeout(retry);for(const set of clients.values())for(const res of set)res.end();clients.clear();await connecting;if(db){await db.query('UNLISTEN *').catch(()=>{});db.release();db=null;}}
 };
}
module.exports={createInboxHints};
