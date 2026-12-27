# P1-19 durable owner closure briefings — source candidate

This is an opt-in implementation for the dedicated V5 POS ledger. It does **not** activate a feature, send a notification, call a paid model, or change any sale, shift, stock, payment or other business record. The existing deterministic provider is the only permitted provider.

## Activation and timing

- Existing operator entitlement and owner preference must allow Kitchen Intelligence. The existing service worker switch `V5_INTELLIGENCE_AUTO_BRIEFING=1` remains required.
- In a separately authorized compatible environment, set `V5_INTELLIGENCE_CLOSURE_QUEUE_SCOPE` to the exact configured tenant/location pair and `V5_INTELLIGENCE_CLOSURE_QUEUE_FROM` to the explicit UTC activation/backfill timestamp (ISO 8601 with Z). Both must agree with the dedicated service scope. Both settings absent leave the earlier worker behavior unchanged; empty, partly configured or mismatched settings fail closed rather than falling back to the earlier worker.
- The durable activation boundary is immutable. A different configured boundary must not silently abandon or duplicate queued closures; any authorized adjustment requires a reviewed migration.
- The existing 60-second timer discovers actual **committed** closures, up to 40 per scan, by oldest closed timestamp and exact shift ID. It does not depend on the latest marker or a gap between trading shifts. It can queue an earlier closure even after another shift has started or on restart. Backfill begins at the explicit boundary; nothing earlier is implicitly imported.
- The execution budget is one eligible closure per tick, with a five-minute lease and at most three attempts. A delayed retry does not block other eligible work. Lost/expired claims cannot publish duplicate summaries. Initial successful briefings and adopted legacy ready evidence are retained without replacement; SQLite `INSERT OR REPLACE` and conflicting UPSERT cannot rewrite protected rows even with recursive triggers off. Ordinary discovery replay, claim progression and scan refresh remain permitted. No automatic owner review resolution or disciplinary action is implemented.

## Evidence and coverage

The queue stores scoped immutable closure identities (opening timestamp, actual close timestamp, business date from opening in Bangkok), claim/attempt state and coverage. The initial briefing retains deterministic findings, recommendations, metrics and comparable-period results. It is distinct from recalculated current owner reports after later authorized amendments. An existing verified first briefing is adopted rather than regenerated; a damaged or missing initial payload is explicitly unavailable. Malformed closure timestamps must not be interpreted or silently suppress valid closure work.

The existing owner-only briefing response adds `closureBriefing` scoped to its exact shift and `closureQueueCoverage` with checked time, retained activation boundary, pending/ready/unavailable counts and monitor state. Missing, partial, stale and unavailable evidence are not zero or an all-clear. This is not immediate push notification or external Grok delivery. The established fraud exception cases/review states remain authoritative; no duplicate fraud case table or dispatch path is created.

## Release and rollback

Source candidate only. Include the new runtime module in the exact build/package inventory, rerun the existing protected release gate (new queue tests imported by the existing Intelligence API suite), perform actual combined POS/Auth/Dashboard acceptance and benchmark bounded scans against a disposable ledger of representative size before activation. Recompute the exact fraud/rollback source profile with other approved changes; do not reuse old release pins.

Before enabling, preserve a verified compatible prior release/controller and tested database restore/retention process for the activation, queue, scan and initial briefing tables. Older binaries omit queue handling and can miss closure work even though financial records remain compatible. Do not roll back to an incompatible binary while either queue configuration key is present or any durable activation, scan or queue row exists; disable generation, retain pending/ready/unavailable evidence, reconcile and verify compatible recovery. No deletion or activation-boundary mutation through normal functionality; reviewed separate archival/migration policy is required. This source-only change does not authorize setting runtime configuration or deploying.
