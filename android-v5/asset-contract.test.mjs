import {Script} from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import path from 'node:path';
const root=path.resolve(import.meta.dirname,'..');
const read=file=>readFileSync(path.join(root,file),'utf8');
test('upgrade retains package identity and universal branding',()=>{
 assert.match(read('android-v5/app/build.gradle'),/applicationId "io.customli.v5pos"/);
 assert.match(read('android-v5/app/src/main/res/values/strings.xml'),/<string name="app_name">Customli<\/string>/);
 assert.match(read('android-v5/app/build.gradle'),/versionCode\(testEnvironment \? 10023 : 10024\)/);
 assert.match(read('android-v5/app/build.gradle'),/versionName\(testEnvironment \? "1\.2\.11" : "1\.2\.12"\)/);
 assert.match(read('universal.jsx'),/const VERSION=environment==='test'\?'1\.2\.11':'1\.2\.12'/);
});
test('credentials use authenticated encryption and backups are disabled',()=>{
 const native=read('android-v5/app/src/main/java/io/customli/pos/DeviceIdentityPlugin.java');
 assert.match(native,/AndroidKeyStore/);assert.match(native,/AES\/GCM\/NoPadding/);
 const manifest=read('android-v5/app/src/main/AndroidManifest.xml');
 assert.match(manifest,/android:allowBackup="false"/);assert.match(manifest,/android:usesCleartextTraffic="false"/);
 assert.doesNotMatch(read('universal.jsx'),/localStorage\.setItem/);
});
test('all three modes ship local assets and native transport bridge',()=>{
 for(const file of ['android-dist/index.html','android-dist/pos/index.html','android-dist/kds/index.html','android-dist/kds/styles.css','android-dist/kds/app.js'])assert.ok(existsSync(path.join(root,file)),file);
 const config=JSON.parse(read('android-v5/app/src/main/assets/capacitor.config.json'));
 assert.equal(config.server.url,undefined);assert.equal(config.plugins.CapacitorHttp.enabled,true);
 assert.match(read('android-dist/pos/index.html'),/window.fetch=\(input,options/);
 assert.match(read('android-dist/pos/index.html'),/window.Capacitor=parent.Capacitor/);
 for(const mode of ['pos','kds']){const html=read('android-dist/'+mode+'/index.html');const bridge=html.match(/<script>([\s\S]*?window\.Capacitor=parent\.Capacitor[\s\S]*?)<\/script>/);assert.ok(bridge,mode+' bridge');new Script(bridge[1],{filename:mode+'-bridge.js'});}
 for(const match of read('android-dist/kds/index.html').matchAll(/(?:src|href)=\"(\.[^\"]+)\"/g))assert.ok(existsSync(path.join(root,'android-dist/kds',match[1])),match[1]);
});
test('native KDS never persists its credential in localStorage or shows code pairing',()=>{
 const kds=read('android-dist/kds/app.js');assert.doesNotMatch(kds,/localStorage\.(?:getItem|setItem|removeItem)\(tokenKey/);
 assert.doesNotMatch(kds,/Enter the eight-digit code/);assert.match(kds,/sessionStorage.getItem\(tokenKey\)/);
 assert.ok(kds.includes('https://customli.io/'+(process.env.CUSTOMLI_ANDROID_ENV==='test'?'v5-kds-test':'v5-kds')));
 assert.doesNotMatch(kds,/navigator.serviceWorker.register/);
});
test('offline authorization expires and online revocation closes mode',()=>{
 const shell=read('universal.jsx');assert.match(shell,/request\(AUTH\+'\/me'/);assert.match(shell,/error.status===401\|\|error.status===403/);
 assert.match(shell,/deviceStore\(\)\?\.clear\(\)/);assert.match(shell,/customli-device-id/);assert.match(shell,/customli-location-id/);
});
test('registered device assignment is location and mode scoped',()=>{
 const native=read('android-v5/app/src/main/java/io/customli/pos/DeviceDiscoveryPlugin.java');
 assert.match(native,/candidate.put\("authenticated", false\)/);
 const shell=read('universal.jsx');assert.match(shell,/devices\/register/);assert.match(shell,/devices\/self/);assert.match(shell,/installationId:installationId\.current/);assert.match(shell,/locations.find\(x=>x.id===locationId\)/);
});

test('Test launcher is independently named, visibly badged and excluded from production',()=>{
 const gradle=read('android-v5/app/build.gradle');
 const manifest=read('android-v5/app/src/main/AndroidManifest.xml');
 assert.match(gradle,/customliLabel: testEnvironment \? 'TEST Customli' : 'Customli'/);
 assert.match(gradle,/customliIcon: testEnvironment \? '@mipmap\/ic_launcher_test' : '@mipmap\/ic_launcher'/);
 assert.match(gradle,/customliRoundIcon: testEnvironment \? '@mipmap\/ic_launcher_test_round' : '@mipmap\/ic_launcher_round'/);
 assert.match(gradle,/if \(testEnvironment\) \{\s*sourceSets.main.res.srcDir 'src\/testEnvironment\/res'/);
 assert.ok(manifest.includes('android:icon="${customliIcon}"')&&manifest.includes('android:roundIcon="${customliRoundIcon}"'));
 const res='android-v5/app/src/testEnvironment/res/';
 const build=read('scripts/build-android.mjs');
 assert.match(build,/appName:isTest\?'TEST Customli':'Customli'/);
 const foreground=read(res+'drawable/ic_launcher_test_foreground.xml');
 const badge=foreground.match(/android:fillColor="#FFFFFF" android:pathData="([^"]+)"/)?.[1];assert.ok(badge);
 assert.match(read(res+'values/ic_launcher_test_background.xml'),/#244AC7/);
 assert.match(read('android-v5/app/src/main/res/values/ic_launcher_background.xml'),/#000000/);
 for(const icon of ['ic_launcher_test','ic_launcher_test_round']){
  const legacy=read(res+'mipmap-anydpi/'+icon+'.xml');
  assert.ok(legacy.includes(badge));assert.match(legacy,/#244AC7/);
  const adaptive=read(res+'mipmap-anydpi-v26/'+icon+'.xml');
  assert.match(adaptive,/@drawable\/ic_launcher_test_foreground/);
  assert.match(adaptive,/@color\/ic_launcher_test_background/);
 }
});
