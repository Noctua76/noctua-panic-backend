'use strict';
// Archive is an operational boundary, not a deletion or a synonym for inactive.
function archivedSiteResponse(res) {
 return res.status(403).json({status:'error',code:'SITE_ARCHIVED',message:'This site is archived. Restore it before using operational functions.'});
}
function operationalTarget(req) {
 const path=(req.originalUrl||req.path||'').split('?')[0];
 const write=!['GET','HEAD','OPTIONS'].includes(req.method);
 // History, reports, attachments, archive/restore and audit readers are deliberately absent.
 let match=path.match(/^\/patrols\/sites\/(\d+)\/details\/?$/);
 if(match)return {kind:'site',id:match[1]};
 match=path.match(/^\/settings\/sites\/(\d+)\/(patrol-points|patrol-schedules|random-patrol-config)(?:\/|$)/);
 if(match&&!/\/history(?:\/|$)/.test(path))return {kind:'site',id:match[1]};
 match=path.match(/^\/patrol-points\/(\d+)\/qr\/?$/);
 if(match)return {kind:'point',id:match[1]};
 if(path==='/patrols/random-schedules')return {kind:'site',id:req.query?.site_id};
 if(write){
  match=path.match(/^\/patrols\/manual\/(\d+)\/cancel\/?$/);
  if(match)return {kind:'schedule',id:match[1]};
  match=path.match(/^\/settings\/patrol-points\/(\d+)(?:\/|$)/);
  if(match)return {kind:'point',id:match[1]};
  match=path.match(/^\/settings\/patrol-schedules\/(\d+)(?:\/|$)/);
  if(match)return {kind:'schedule',id:match[1]};
  if(/^\/settings\/guards(?:\/\d+)?\/?$/.test(path)&&req.body?.site_id)return {kind:'site',id:req.body.site_id};
 }
 if(write&&req.body?.site_id&&!/history|corrections/.test(path))return {kind:'site',id:req.body.site_id};
 return null;
}
async function enforceOperationalSiteAccess(req,res,db){
 const target=operationalTarget(req);if(!target)return false;
 const company=Number(req.auth?.effective_company_id),id=Number(target.id);
 if(!Number.isSafeInteger(company)||company<1||!Number.isSafeInteger(id)||id<1){res.status(404).json({status:'error',code:'SITE_NOT_FOUND'});return true;}
 const join=target.kind==='point'?'JOIN patrol_points target ON target.site_id=s.id':target.kind==='schedule'?'JOIN patrol_schedules target ON target.site_id=s.id':'';
 const row=(await db.query(`SELECT s.status FROM sites s ${join} WHERE ${target.kind==='site'?'s':'target'}.id=$1 AND s.company_id=$2`,[id,company])).rows[0];
 if(!row){res.status(404).json({status:'error',code:'SITE_NOT_FOUND'});return true;}
 if(row.status==='archived'){archivedSiteResponse(res);return true;}return false;
}
async function operationalExclusions(db,companyId){
 const result=await db.query(`SELECT COALESCE(array_agg(DISTINCT s.id),'{}') AS site_ids,
 COALESCE(array_agg(DISTINCT g.id) FILTER(WHERE g.id IS NOT NULL),'{}') AS guard_ids
 FROM sites s LEFT JOIN guards g ON g.site_id=s.id WHERE s.company_id=$1 AND s.status='archived'`,[companyId]);
 return result.rows[0];
}
module.exports={archivedSiteResponse,operationalTarget,enforceOperationalSiteAccess,operationalExclusions};
