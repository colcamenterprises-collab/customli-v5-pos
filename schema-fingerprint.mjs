import {createHash} from 'node:crypto';
// Exact SQL schema hash, same canonical order as the writer fence.
export function schemaFingerprintConnection(db){const version=Number(db.prepare('PRAGMA user_version').get().user_version),schema=db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name').all();return createHash('sha256').update(JSON.stringify([version,schema])).digest('hex');}
