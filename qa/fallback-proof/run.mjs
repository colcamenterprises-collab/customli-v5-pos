// Read-only, isolated fixture harness. No live data, service changes, or protected-gate override.
import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [mode,candidateDir,fallbackDir]=process.argv.slice(2);
if(!['prospective','stock'].includes(mode)||!candidateDir||!fallbackDir)throw Error('Usage: node qa/fallback-proof/run.mjs prospective|stock EXACT_B662_SOURCE EXACT_FALLBACK_SOURCE');
const originalPins={
  "daily-form-visibility.mjs": "c553ba31466245cb1b6f6e8274c784e8438a16cc",
  "native-purchasing-shortlist.mjs": "8887c0c0d623dd57ed7ba5de8a16a24ed0915b0a",
  "prospective-cost-revision.mjs": "8635bd845154d3213ee1a6cee809b42cdce276b3",
  "prospective-recipe-cost.mjs": "e94cd178cf95413bfa957e0a5fccf42d2eba185a",
  "purchasing-authority-reference.mjs": "fb782564577231db0b4554f8b341ae4eb3b9b6b9",
  "sales-costs.mjs": "9c7eea8924edda6d0855b3721c2af3d5da8b5d2a",
  "stock-control.mjs": "d6591ad17e3adb3c3f3735cdfddde318bc3ff6ee"
};
const fallbackPins={
  "daily-form-visibility.mjs": "fa8b2b22274ed1864d594b4a35a0a8e6b5544f10",
  "native-purchasing-shortlist.mjs": "abcba036291a9b22f3a37db5c1376fa5f016583f",
  "prospective-cost-revision.mjs": "decfa678cce95ab760e66367ecd50cda64cb2cdb"
};
const verified=(dir,name,pin)=>{const bytes=readFileSync(join(dir,name));const actual=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');if(actual!==pin)throw Error('Source pin differs: '+name);return bytes.toString('utf8')};
const base=pathToFileURL(resolve(candidateDir)+'/').href,mods={};
const keys=mode==='prospective'?['prospective-cost-revision.mjs','prospective-recipe-cost.mjs','sales-costs.mjs']:['stock-control.mjs','daily-form-visibility.mjs','native-purchasing-shortlist.mjs','purchasing-authority-reference.mjs'];
for(const k of keys){mods[k]=verified(candidateDir,k,originalPins[k]);if(fallbackPins[k])mods[k+'?fallback']=verified(fallbackDir,k,fallbackPins[k]);}
if(mode==='prospective')mods['sales-costs.mjs?fallback']=mods['sales-costs.mjs'].replace("'./prospective-cost-revision.mjs'","'./prospective-cost-revision.mjs?fallback'");
else mods['stock-control.mjs?fallback']=mods['stock-control.mjs'].replace("'./native-purchasing-shortlist.mjs'","'./native-purchasing-shortlist.mjs?fallback'").replace("'./daily-form-visibility.mjs'","'./daily-form-visibility.mjs?fallback'");
const fixture='qa-fallback-'+mode+'.mjs';
mods[fixture]=readFileSync(new URL('./'+mode+'-fixture.mjs',import.meta.url),'utf8');
const map=new Map(Object.entries(mods).map(([k,v])=>[new URL(k,base).href,v]));
registerHooks({resolve(s,c,n){let u;try{u=new URL(s,c.parentURL||base).href}catch{};if(map.has(u))return {url:u,shortCircuit:true};return n(s,c)},load(u,c,n){if(map.has(u))return {format:'module',source:map.get(u),shortCircuit:true};return n(u,c)}});
await import(new URL(fixture,base));
