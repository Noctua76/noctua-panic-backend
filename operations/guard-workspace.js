const { shiftInstant } = require("./guard-shift-clock");
const PAGE_SIZE = 20;
const ASSIGNMENT_REASON = 'Multiple eligible guard sessions';
const workspaceError = (status, code) => Object.assign(new Error(code), {status, code});

// Revision includes only source facts. Acknowledgements and notes cannot reopen a review.
const reviewGroups = (where) => `
 SELECT p.company_id,p.site_id,p.guard_id,p.session_id,min(p.guard_name) AS guard_name,min(p.site_name) AS site_name,
   p.scheduled_shift_start::text AS shift_start,p.scheduled_shift_end::text AS shift_end,p.timezone,
   MAX(${shiftInstant('gs', 'end')}) AS shift_end_at,COUNT(*)::int AS patrol_count,
   md5(jsonb_build_array(p.scheduled_shift_start,p.scheduled_shift_end,p.timezone,
     jsonb_agg(jsonb_build_array(p.history_id,p.source_key,p.schedule_id,p.schedule_type,p.random_occurrence_id,p.point_id,
       p.scheduled_at AT TIME ZONE 'UTC',p.missed_at AT TIME ZONE 'UTC') ORDER BY p.history_id))::text) AS revision
 FROM guard_ops_shift_review_patrols p JOIN guard_sessions gs ON gs.id=p.session_id WHERE ${where}
 GROUP BY p.company_id,p.site_id,p.guard_id,p.session_id,p.scheduled_shift_start,p.scheduled_shift_end,p.timezone`;

const currentReviews = `WITH groups AS (${reviewGroups('p.company_id=$1')}), pending AS MATERIALIZED (
 SELECT g.* FROM groups g
 WHERE NOT EXISTS (SELECT 1 FROM guard_ops_shift_review_actions a
   WHERE (a.company_id,a.site_id,a.guard_id,a.session_id,a.revision)=(g.company_id,g.site_id,g.guard_id,g.session_id,g.revision)
     AND a.action='completed')
), bounds AS (
 SELECT total, LEAST($3::int, GREATEST(0, (total-1)/$2::int)*$2::int) AS page_offset
 FROM (SELECT count(*)::int AS total FROM pending) tally
)
 SELECT p.*,b.total,b.page_offset FROM bounds b
 LEFT JOIN LATERAL (
 SELECT * FROM pending ORDER BY session_id DESC,site_id DESC LIMIT ($2::int+1) OFFSET b.page_offset
 ) p ON true
 ORDER BY p.session_id DESC,p.site_id DESC`;
const currentAssignments = `WITH groups AS (
 SELECT o.site_id,s.name AS site_name,o.local_at::date::text AS day,count(*)::int AS patrol_count
 FROM guard_operational_occurrences o JOIN sites s ON (s.company_id,s.id)=(o.company_id,o.site_id) AND s.status<>'archived'
 JOIN companies c ON c.id=o.company_id AND c.status IN ('active','pilot')
 WHERE o.company_id=$1 AND o.coverage_limited GROUP BY o.site_id,s.name,o.local_at::date)
 SELECT *,sum(patrol_count) OVER()::int AS total FROM groups ORDER BY day DESC,site_id DESC LIMIT $2 OFFSET $3`;

async function queuePage(client, company, kind, offset = 0) {
  if (kind === 'reviews') {
    const {rows} = await client.query(currentReviews,[company,PAGE_SIZE,offset]);
    const {total,page_offset:pageOffset} = rows[0];
    const items = rows.filter(row=>row.session_id!==null).slice(0,PAGE_SIZE)
      .map(({total,page_offset,...item})=>item);
    return {items,count:total,offset:pageOffset,previous:pageOffset>0?Math.max(0,pageOffset-PAGE_SIZE):null,
      next:pageOffset+PAGE_SIZE<total?pageOffset+PAGE_SIZE:null};
  }
  const {rows} = await client.query(currentAssignments,[company,PAGE_SIZE+1,offset]);
  return {
    items: rows.slice(0,PAGE_SIZE).map(({total, ...item}) => item),
    count: rows[0]?.total ?? (offset === 0 ? 0 : null),
    next: rows.length > PAGE_SIZE ? offset+PAGE_SIZE : null,
  };
}

async function workspaceSnapshot(client, company, reviewOffset = 0) {
  return {
    reviews: await queuePage(client, company, 'reviews', reviewOffset),
    assignments: await queuePage(client, company, 'assignments'),
  };
}

// A site card represents only its latest incident. Focused monitoring tracks the
// exact incident, including terminal state, within the same tenant and guard scope.
async function readWorkspaceIncident(client, company, id, includeResolved = false) {
  const {rows:[incident]} = await client.query(`SELECT i.id AS "incidentDbId",i.status,i.incident_ref AS "incidentId",
    s.name AS site,g.full_name AS guard,i.trigger_time AS "triggerTime",i.incident_latitude AS "incidentLatitude",
    i.incident_longitude AS "incidentLongitude",i.incident_accuracy AS "incidentAccuracy",i.incident_address AS "incidentAddress"
    FROM incidents i JOIN sites s ON (s.company_id,s.id)=(i.company_id,i.site_id) AND s.status<>'archived'
    JOIN guards g ON g.id=i.guard_ref AND g.access_mode='standard'
    JOIN sites owner ON owner.id=g.site_id AND owner.company_id=i.company_id AND owner.status<>'archived'
    JOIN companies co ON co.id=i.company_id AND co.status IN ('active','pilot')
    WHERE i.company_id=$1 AND i.id=$2 AND (i.status IN ('active','in_progress') OR ($3 AND i.status='resolved'))`,
    [company,id,includeResolved]);
  return incident ?? null;
}

async function reviewDetails(client, scope, limit, offset = 0, actionLimit = limit) {
  const keys = [scope.company,scope.site,scope.guard,scope.session];
  const where = '(p.company_id,p.site_id,p.guard_id,p.session_id)=($1,$2,$3,$4)';
  const {rows:[current]} = await client.query(reviewGroups(where), keys);
  const completed = await client.query(`SELECT id,revision,at,actor_name,actor_user_id,note,
      snapshot->'review' AS review FROM guard_ops_shift_review_actions
      WHERE (company_id,site_id,guard_id,session_id)=($1,$2,$3,$4) AND action='completed'
      AND ($5::text IS NULL OR revision=$5) ORDER BY id DESC LIMIT $6 OFFSET $7`,[...keys,scope.revision||null,actionLimit+1,offset]);
  let coordination;
  if (scope.revision || !current) {
    const {rows:[saved]} = await client.query(`SELECT id,revision,at,actor_name,actor_user_id,note,snapshot
      FROM guard_ops_shift_review_actions WHERE (company_id,site_id,guard_id,session_id)=($1,$2,$3,$4)
      AND action='completed' AND ($5::text IS NULL OR revision=$5) ORDER BY id DESC LIMIT 1`,[...keys,scope.revision||null]);
    if (!saved) throw workspaceError(404,'SHIFT_REVIEW_NOT_FOUND');
    const {snapshot,...receipt}=saved;
    coordination = {...snapshot,receipt};
  } else {
    coordination = {review:current};
  }

  const {review} = coordination;
  const receipt = coordination.receipt || completed.rows.find(item=>item.revision===review.revision) || (current && !scope.revision
    ? (await client.query(`SELECT id,revision,at,actor_name,actor_user_id,note FROM guard_ops_shift_review_actions
        WHERE (company_id,site_id,guard_id,session_id)=($1,$2,$3,$4) AND revision=$5 AND action='completed'`,[...keys,review.revision])).rows[0]
    : null);
  const patrols = coordination.patrols
    ? coordination.patrols.slice(offset,offset+limit+1)
    : (await client.query(`SELECT p.*,COALESCE(to_jsonb(pp)->>'point_name',to_jsonb(pp)->>'name') AS point_name FROM guard_ops_shift_review_patrols p
        LEFT JOIN patrol_points pp ON pp.id=p.point_id AND (to_jsonb(pp)->>'site_id')::int=p.site_id
        WHERE ${where} ORDER BY p.history_id LIMIT $5 OFFSET $6`,[...keys,limit+1,offset])).rows;
  const items = patrols.slice(0,limit);
  const notes = (await client.query(`SELECT id,revision,at,actor_name,actor_user_id,note FROM guard_ops_shift_review_actions
    WHERE (company_id,site_id,guard_id,session_id)=($1,$2,$3,$4) AND action='note'
    AND ($5::text IS NULL OR revision=$5) ORDER BY id DESC LIMIT $6 OFFSET $7`,[...keys,scope.revision||null,actionLimit+1,offset])).rows;
  const moreRecords=patrols.length>limit;
  const moreActions=notes.length>actionLimit || completed.rows.length>actionLimit;
  return {review, current_revision:current?.revision??null, receipt, patrols:items, notes:notes.slice(0,actionLimit),
    revisions:completed.rows.slice(0,actionLimit), moreRecords, moreActions, next:moreRecords||moreActions?offset+limit:null};
}

async function writeReview(client, scope, actor, input) {
  const keys = [scope.company,scope.site,scope.guard,scope.session];
  // Serialize actions for this session. A single statement reads the facts and calculates the revision.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`aegis:shift-review:${scope.company}:${scope.session}`]);
  const {rows:[replay]} = await client.query(`SELECT id,site_id,guard_id,session_id,revision,action,at,actor_name,note
    FROM guard_ops_shift_review_actions WHERE (company_id,actor_user_id,request_id)=($1,$2,$3)`,[scope.company,actor.id,input.request]);
  if (replay) {
    if (replay.site_id!==scope.site || replay.guard_id!==scope.guard || replay.session_id!==scope.session ||
        replay.revision!==input.revision || replay.action!==input.action || replay.note!==input.note) {
      throw workspaceError(409,'REVIEW_REQUEST_REPLAY_CONFLICT');
    }
    return replay;
  }
  const {rows:[previous]} = await client.query(`SELECT id,revision,action,at,actor_name,note FROM guard_ops_shift_review_actions
    WHERE (company_id,site_id,guard_id,session_id,revision)=($1,$2,$3,$4,$5) AND action='completed'`,[...keys,input.revision]);
  if (previous) throw workspaceError(409,'SHIFT_REVIEW_ALREADY_COMPLETED');
  const {rows:[source]} = await client.query(`WITH patrols AS MATERIALIZED (SELECT p.*,COALESCE(to_jsonb(pp)->>'point_name',to_jsonb(pp)->>'name') AS point_name
    FROM guard_ops_shift_review_patrols p LEFT JOIN patrol_points pp ON pp.id=p.point_id AND (to_jsonb(pp)->>'site_id')::int=p.site_id
    WHERE (p.company_id,p.site_id,p.guard_id,p.session_id)=($1,$2,$3,$4)),
    review AS (${reviewGroups('(p.company_id,p.site_id,p.guard_id,p.session_id)=($1,$2,$3,$4)').replace('guard_ops_shift_review_patrols p','patrols p')})
    SELECT to_jsonb(review) AS review,
     CASE WHEN review.revision=$5 AND $6='completed' THEN (SELECT jsonb_agg(p ORDER BY history_id) FROM patrols p) END AS patrols
    FROM review`,[...keys,input.revision,input.action]);
  if (!source) throw workspaceError(404,'SHIFT_REVIEW_NOT_FOUND');
  if (source.review.revision!==input.revision) throw workspaceError(409,'SHIFT_REVIEW_CHANGED');
  const {rows:[saved]} = await client.query(`INSERT INTO guard_ops_shift_review_actions
    (company_id,site_id,guard_id,session_id,revision,action,actor_user_id,actor_name,request_id,note,snapshot)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT DO NOTHING RETURNING id,revision,action,at,actor_name,note`,
    [...keys,input.revision,input.action,actor.id,actor.name,input.request,input.note,input.action==='completed'?JSON.stringify(source):null]);
  if (!saved) throw workspaceError(409,'REVIEW_REQUEST_REPLAY_CONFLICT');
  return saved;
}

module.exports = {workspaceSnapshot,queuePage,readWorkspaceIncident,reviewDetails,writeReview,workspaceError,PAGE_SIZE,ASSIGNMENT_REASON,reviewGroups};
