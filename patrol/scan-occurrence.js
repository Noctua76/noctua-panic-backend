const timestampFormat = 'YYYY-MM-DD"T"HH24:MI:SS.US';

// The Routine log key is the stored wall time, including on days where
// two wall times map to the same instant at a DST transition.
function scanOccurrenceId(type, id, scheduled) {
  return `(${type} || ':' || ${id} || CASE WHEN ${type} = 'recurring'
    THEN ':' || to_char(${scheduled}, '${timestampFormat}') ELSE '' END)`;
}

function parseScanOccurrence(value) {
  if (typeof value !== "string" || value.length > 64) return null;
  const match = /^(recurring|manual|random):([1-9]\d{0,15})(?::(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}))?$/.exec(value);
  if (!match) return null;
  const [, type, id, scheduled] = match;
  if ((type === "recurring") !== Boolean(scheduled) || !Number.isSafeInteger(Number(id))) return null;
  if (scheduled) {
    const date = new Date(scheduled.slice(0, -3) + "Z");
    if (scheduled.startsWith("0000") || !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, -1) !== scheduled.slice(0, -3)) return null;
  }
  return { type, id: Number(id), scheduled: scheduled || null };
}

module.exports = { scanOccurrenceId, parseScanOccurrence };
