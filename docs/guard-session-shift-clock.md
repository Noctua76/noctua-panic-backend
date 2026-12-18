# Guard shift clock and recurring patrols

Check-in selects a shift in the site's company time zone. The session keeps the local start and end for existing consumers and also stores the selected time zone and two absolute instants. PostgreSQL resolves local times with its time zone rules at check-in. An overnight shift ends on the following local day. A timezone change applies to subsequent check-ins.

The migration adds nullable columns. It does not update historical rows or sessions open during deployment. A legacy session with no stored instant interprets its scheduled times as Athens wall time, as the original check-in did. Its access deadline uses the stored end plus 15 wall-clock minutes interpreted in Athens, preserving the original calculation. New sessions expire 15 elapsed minutes after the stored end. The periodic worker records closure the next time it sees an expired open session. QR eligibility closes at the earlier of the shift end and the patrol deadline, without the access grace period.

Routine slots retain the wall-clock anchor date, cadence, schedule ID and scheduled wall time used by existing scans. Readers start their calculation near the requested window regardless of the age of an active schedule. A matched scan closes only that occurrence. The stored patrol time and GPS are preserved.

The Guard Web App displays the company-local values and receives the authoritative QR status from the Backend. Its existing client-side countdown and refresh timer still parse the local value in the browser's timezone. In a different browser timezone, the next existing poll can be needed to reflect the transition. The API also returns the exact UTC instants for a future client change.

## Event Logs attendance

Event Logs uses one database time per request. Event Logs groups attendance by site and the actual start and end instants of each session's shift. Two sessions linked to the same stored scheduled-shift row can represent different windows after a change of time basis. Each window has its own stable `shift_key`. Sessions with the same window contribute to one coverage total. A scheduled shift with no bound session uses the site's company calendar. The date filter selects the day the shift began in that calendar. When no day is selected, the existing view continues to include overnight shifts and the early shifts of the next day. The Dashboard renders the status and attendance totals returned by the Backend.

Coverage uses the union of measured session intervals, clamped to the scheduled shift and the current time. Overlapping sessions cannot count twice. The access grace period is still available to the session, while the shift has finished and coverage has stopped. A full London night across the spring or autumn clock change is respectively 420 or 540 elapsed minutes.

The attendance migration records instants for future verified writers while preserving original values. It adds no backfill. Legacy shift bounds retain the Athens rule. Verified legacy receipts supply actual login and logout instants where available. Uncertified older values retain their stored presentation and overlap evidence without manufacturing an actual UTC timestamp.

## Selected QR occurrence and rollout

The Patrol Board issues an occurrence ID using the type and the persisted identity of the row. Routine IDs also carry the original scheduled wall time, so two Routine slots remain different even across a clock transition. The authenticated scan route verifies the selected site, company, checkpoint and window. The existing database uniqueness indexes protect concurrent submissions. A successful response repeats the ID that was recorded.

Deploy Backend #38 first and apply its additive migrations. Then deploy Dashboard #60 and the Guard Web App PR. Verify the three builds in a test tenant before wider operational acceptance. The updated Guard Web App requires an occurrence-aware Patrol Board before it will submit a scan.

An older installed PWA may still send only the schedule ID. It can scan when the schedule has one eligible occurrence. When multiple occurrences are eligible, the Backend returns a refresh message and records nothing. For that case the user needs to reload or reopen the PWA with its updated code and select the intended row again. A rejected or completed selection does not cause a scan to move to a neighboring row.
