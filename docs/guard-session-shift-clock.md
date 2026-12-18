# Guard shift clock and recurring patrols

Check-in selects a shift in the site's company time zone. The session keeps the local start and end for existing consumers and also stores the selected time zone and two absolute instants. PostgreSQL resolves local times with its time zone rules at check-in. An overnight shift ends on the following local day. A timezone change applies to subsequent check-ins.

The migration adds nullable columns. It does not update historical rows or sessions open during deployment. A legacy session with no stored instant interprets its scheduled times as Athens wall time, as the original check-in did. Its access deadline uses the stored end plus 15 wall-clock minutes interpreted in Athens, preserving the original calculation. New sessions expire 15 elapsed minutes after the stored end. The periodic worker records closure the next time it sees an expired open session. QR eligibility closes at the earlier of the shift end and the patrol deadline, without the access grace period.

Routine slots retain the wall-clock anchor date, cadence, schedule ID and scheduled wall time used by existing scans. Readers start their calculation near the requested window regardless of the age of an active schedule. A matched scan closes only that occurrence. The stored patrol time and GPS are preserved.

The Guard Web App displays the company-local values and receives the authoritative QR status from the Backend. Its existing client-side countdown and refresh timer still parse the local value in the browser's timezone. In a different browser timezone, the next existing poll can be needed to reflect the transition. The API also returns the exact UTC instants for a future client change.
