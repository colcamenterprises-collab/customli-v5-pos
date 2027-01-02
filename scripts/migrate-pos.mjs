#!/usr/bin/env node
// Runs the POS startup migrations once against V5_DATA_DIR and exits without listening.
// Deploy step for zero-downtime releases: migrate first, then start the new instance with
// V5_SKIP_STARTUP_MIGRATIONS=1 so the serving process performs no schema writes.
if(!process.env.V5_DATA_DIR){console.error('V5_DATA_DIR is required');process.exit(2);}
process.env.V5_MIGRATE_ONLY='1';
delete process.env.V5_SKIP_STARTUP_MIGRATIONS;
await import('../server.mjs');
