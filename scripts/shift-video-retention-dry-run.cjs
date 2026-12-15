'use strict';
const {Client}=require('pg');
const {runtimeDatabaseOptions}=require('../security/database-tls');
async function retentionInventory(db){
 return(await db.query(`SELECT retention_version,deletion_hold,count(*)::int captures,
 count(*) FILTER(WHERE storage_state='READY')::int ready,
 count(*) FILTER(WHERE ready_at IS NULL)::int ready_timestamp_unknown,
 count(*) FILTER(WHERE NOT deletion_hold AND physically_deleted_at IS NULL AND cleanup_due_at<=now())::int cleanup_candidates,
 count(*) FILTER(WHERE physically_deleted_at IS NOT NULL)::int confirmed_deleted
 FROM shift_report_video_captures GROUP BY retention_version,deletion_hold ORDER BY retention_version,deletion_hold`)).rows;
}
async function main(){if(process.argv.length>2)throw Error('READ_ONLY_NO_EXECUTION_FLAGS');const db=new Client(runtimeDatabaseOptions());try{await db.connect();await db.query('BEGIN READ ONLY');await db.query("SET LOCAL statement_timeout='5s'");const inventory=await retentionInventory(db);await db.query('ROLLBACK');console.log(JSON.stringify({read_only:true,inventory}));}finally{await db.end();}}
if(require.main===module)main().catch(()=>{console.error('VIDEO_RETENTION_INVENTORY_UNAVAILABLE');process.exitCode=1;});
module.exports={retentionInventory};
