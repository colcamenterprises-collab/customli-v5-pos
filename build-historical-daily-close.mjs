/** Build an immutable historical package from a restricted legacy export. Never writes live data. */
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {validateHistoricalClose} from './historical-daily-close.mjs';
const [input,output,expectedSha,tenantId,locationId,source]=process.argv.slice(2);
if(!input||!output||!/^[0-9a-f]{64}$/.test(expectedSha||'')||!tenantId||!locationId||!source)throw Error('Usage: build-archive INPUT OUTPUT SHA256 TENANT LOCATION SOURCE');
const original=readFileSync(input);
if(createHash('sha256').update(original).digest('hex')!==expectedSha)throw Error('Source digest changed');
const raw=JSON.parse(original);
const archive={schemaVersion:1,source,tenantId,locationId,sourceSha256:expectedSha,sales:raw.sales,stock:raw.stock};
const verified=validateHistoricalClose(archive);
writeFileSync(output,JSON.stringify(archive)+'\n',{mode:0o600,flag:'wx'});
console.log(JSON.stringify({forms:verified.sales.size,stockRecords:verified.stock.size,archived:archive.sales.filter(x=>x.deletedAt!==null).length,sourceSha256:expectedSha}));
