// Fixed execution rules. Environment flags do not override these values.
const INCIDENT_RULES = Object.freeze({
  activeToInProgressMinutes: 2,
  resolvedTimelineVisibilityHours: 2,
  defaultPanicPriority: 'High',
});
const AI_MODEL = 'gpt-4.1-mini';
module.exports = { INCIDENT_RULES, AI_MODEL };
