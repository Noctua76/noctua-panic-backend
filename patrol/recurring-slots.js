// Return only slots in [start, end), without shifting the original wall-clock
// anchor or generating earlier slots. The caller supplies the site time zone.
function recurringSlots(anchor, hours, start, end) {
  const cadence = `make_interval(hours => ${hours})`;
  return `generate_series(
    ${anchor} + GREATEST(0, CEIL(
      EXTRACT(EPOCH FROM ((${start})::timestamp - ${anchor})) /
      NULLIF(EXTRACT(EPOCH FROM ${cadence}), 0)
    ))::double precision * ${cadence},
    (${end})::timestamp - INTERVAL '1 microsecond',
    CASE WHEN ${hours} > 0 THEN ${cadence} END
  )`;
}

module.exports = { recurringSlots };
