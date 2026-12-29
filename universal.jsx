import {LanguageControl,LocaleText,useLocale,useLocaleScope} from './locale-ui.jsx';
import React,{useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ArrowLeft,Check,CircleAlert,Eye,EyeOff,House,LayoutDashboard,LifeBuoy,LogOut,Monitor,Printer,Receipt,UtensilsCrossed} from 'lucide-react';
import DashboardLogin from './dashboard-login.jsx';
import Select from './select.jsx';
import './design-system.css';
import styles from './universal.module.css';
import {manifestUrl,verifyStagedManifest,updateDisposition} from './android-update-policy.mjs';

const ORIGIN=import.meta.env.VITE_PLATFORM_ORIGIN||'https://customli.io';
const AUTH=import.meta.env.VITE_AUTH_API_BASE||ORIGIN+'/v5-auth/api/auth';
const POS_API=import.meta.env.VITE_API_BASE||ORIGIN+'/v5/api';
const environment=import.meta.env.VITE_ANDROID_ENV||'production';
const VERSION=environment==='test'?'1.2.13':'1.2.12';
// Environment-specific public verification key, injected only by an approved build.
// Empty key disables network checks and leaves every existing workflow untouched.
const UPDATE_PUBLIC_KEY=import.meta.env.VITE_ANDROID_UPDATE_PUBLIC_KEY||'';
const deviceStore=()=>window.Capacitor?.Plugins?.DeviceIdentity;
const currency=n=>new Intl.NumberFormat('en-GB',{style:'currency',currency:'THB'}).format(Number(n||0)/100);
async function request(url,token='',body,device){
 const headers={'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{}),...(device?{'X-Customli-Location':device.locationId,'X-Customli-Installation':device.installationId,'X-Customli-Mode':device.mode,...(device.posDeviceId?{'X-Customli-Pos-Device':device.posDeviceId}:{})}:{})};
 const method=body===undefined?'GET':'POST';
 let status,data;
 const native=window.Capacitor?.Plugins?.CapacitorHttp;
 if(native){const response=await native.request({url,method,headers,...(body===undefined?{}:{data:body}),connectTimeout:8000,readTimeout:12000});status=response.status;data=response.data;}
 else{const response=await fetch(url,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(12000)});status=response.status;data=await response.json();}
 if(status<200||status>=300)throw Object.assign(new Error(data?.message||'Customli could not connect. Please try again.'),{status});
 return data;
}
function CustomerDisplay({token,device}){const {t,language}=useLocale();
 const [display,setDisplay]=useState(null),[offline,setOffline]=useState(false);
 useEffect(()=>{let active=true;const update=async()=>{try{const next=await request(POS_API+'/display?posDeviceId='+encodeURIComponent(device.posDeviceId||''),token,undefined,device);if(active){setDisplay(next);setOffline(next.stale===true);}}catch{if(active)setOffline(true);}};update();const timer=setInterval(update,1000);return()=>{active=false;clearInterval(timer);};},[token,device.posDeviceId]);
 const waiting=!display||display.state==='waiting';
 const safeLogo=display?.branding?.logo&&/^(?:https:\/\/customli\.io\/|data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+$)/.test(display.branding.logo)?display.branding.logo:null;
 return <main className={styles.customer}>
  <header><LanguageControl/>{safeLogo&&<img src={safeLogo} alt=""/>}<h1>{display?.branding?.name||t('Welcome')}</h1></header>
  {offline?<div className={styles.waiting}><h2><LocaleText text={"Reconnecting"}/></h2><p><LocaleText text={"Your cashier can help with your order."}/></p></div>:waiting?<div className={styles.waiting}><h2><LocaleText text={"Ready when you are"}/></h2><p><LocaleText text={"Your order will appear here."}/></p></div>:<>
   <div className={styles.items}>{(display.items||[]).map((item,index)=><article key={index}><span>{item.quantity} × {item.localizedNames?.[language]||item.name}</span><strong>{currency(item.unitPrice*item.quantity)}</strong></article>)}</div>
   <footer><div><span><LocaleText text={"Subtotal"}/></span><strong>{currency(display.subtotal)}</strong></div>{Number(display.deliveryFeeMinor)>0&&<div><span><LocaleText text="Delivery fee"/></span><strong>{currency(display.deliveryFeeMinor)}</strong></div>}{Number(display.discount)>0&&<div><span><LocaleText text={"Discount"}/></span><strong>−{currency(display.discount)}</strong></div>}<div className={styles.total}><span><LocaleText text={"Total"}/></span><strong>{currency(display.total)}</strong></div><p>{t(display.state==='recorded'?'Thank you. Your order has been recorded.':'Please complete payment with your cashier.')}</p></footer>
  </>}
 </main>;
}
function dashboardAllowed(identity){
 if(Array.isArray(identity.staffAccess))return identity.staffAccess.some(g=>g?.permissions.includes('applications.dashboard'));
 return identity.memberships?.some(m=>['Owner','Manager'].includes(m.role))||false;
}
const appModes=['POS','KDS','CDS'];
const modesFor=location=>Array.isArray(location?.modes)?appModes.filter(mode=>location.modes.includes(mode))
 : appModes.filter(mode=>mode!=='KDS'||['Owner','Manager'].includes(location?.role));
// This is an affordance only; registration remains server-authorized.
function canSetUpAt(identity,location){
 if(!identity||!location)return false;
 if(Array.isArray(identity.staffAccess))return identity.staffAccess.some(grant=>grant?.tenantId===location.tenantId&&grant.permissions?.includes('administration.devices')&&grant.locations?.includes(location.id));
 return ['Owner','Manager'].includes(location.role);
}
function FirstPasswordField({value,onChange,confirmation=false}){
 const {t}=useLocale();const [visible,setVisible]=useState(false);
 const show=confirmation?'Show confirm new password':'Show new password',hide=confirmation?'Hide confirm new password':'Hide new password';
 return <div className={styles.passwordGroup}><label>{t(confirmation?'Confirm password':'New password')}<span className={styles.passwordField}><input type={visible?'text':'password'} autoComplete="new-password" required minLength={8} maxLength={128} value={value} onChange={onChange}/><button type="button" aria-label={t(visible?hide:show)} aria-pressed={visible} onClick={()=>setVisible(v=>!v)}>{visible?<EyeOff size={18} aria-hidden="true"/>:<Eye size={18} aria-hidden="true"/>}</button></span></label></div>;
}
const clearKitchenCache=()=>{for(const key of Object.keys(localStorage))if(/^customli-kds-(?:production|test)-.*(?:board-cache|pending-actions|event-cursor)$/.test(key))localStorage.removeItem(key);};
function App(){const {t}=useLocale();
 const [staffSession,setStaffSession]=useState(false),[setupIdentity,setSetupIdentity]=useState(null),[registrationDenied,setRegistrationDenied]=useState(false),[sessionNotice,setSessionNotice]=useState('');
 const [firstLogin,setFirstLogin]=useState(null),[newPassword,setNewPassword]=useState(''),[confirmPassword,setConfirmPassword]=useState(''),[passwordError,setPasswordError]=useState(''),[currentCredential,setCurrentCredential]=useState('');
 const [screen,setScreen]=useState('loading'),[saved,setSaved]=useState(null),[locations,setLocations]=useState([]),[locationId,setLocationId]=useState(''),[mode,setMode]=useState('POS'),[devices,setDevices]=useState([]),[posDeviceId,setPosDeviceId]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[reconnecting,setReconnecting]=useState(false),[nearby,setNearby]=useState([]);
 const selectedLocation=locations.find(x=>x.id===locationId);
const [nativeLanguageConfig,setNativeLanguageConfig]=useState(null);
 const languageDevice=saved?.device;
 const nativeLanguageScope=languageDevice?JSON.stringify([languageDevice.tenantId,languageDevice.locationId,languageDevice.installationId||languageDevice.id,languageDevice.mode]):null;
 const nativeLanguagePolicy=nativeLanguageConfig?.scope===nativeLanguageScope?nativeLanguageConfig.policy:null;
 useLocaleScope(languageDevice?.tenantId||selectedLocation?.tenantId,languageDevice?.mode==='CDS'?'CDS:'+languageDevice.locationId+':'+(languageDevice.installationId||languageDevice.id):saved?.accountId||'native-launcher',nativeLanguagePolicy);
 useEffect(()=>{if(!saved?.token||!languageDevice||!['POS','CDS'].includes(languageDevice.mode))return;let active=true;request(POS_API+(languageDevice.mode==='CDS'?'/language-policy':'/me'),saved.token,undefined,languageDevice).then(data=>{if(active&&data?.tenantId===languageDevice.tenantId&&(languageDevice.mode!=='CDS'||data.locationId===languageDevice.locationId)&&data.languagePolicy)setNativeLanguageConfig({scope:nativeLanguageScope,policy:data.languagePolicy})}).catch(()=>{});return()=>{active=false}},[nativeLanguageScope,saved?.token]);
 const availableModes=selectedLocation?modesFor(selectedLocation):appModes;
 const changeLocation=id=>{setLocationId(id);setRegistrationDenied(false);setError('');setPosDeviceId('');const modes=modesFor(locations.find(x=>x.id===id));setMode(current=>modes.includes(current)?current:modes[0]||'POS');};
 const [printerAction,setPrinterAction]=useState(false);
 useEffect(()=>{
  const readAction=async()=>{const action=await deviceStore()?.consumeLaunchAction?.();if(action?.action==='printers')setPrinterAction(true)};
  readAction().catch(()=>{});
  window.addEventListener('customli:launch',readAction);
  return()=>window.removeEventListener('customli:launch',readAction);
 },[]);
 useEffect(()=>{
  if(printerAction&&screen==='mode'&&saved?.device.mode==='POS'){
   const frame=document.querySelector('iframe[data-customli-mode="POS"]');
   const send=()=>frame?.contentWindow?.postMessage({type:'customli:printer-setup'},window.location.origin);
   const ready=e=>{if(e.source===frame?.contentWindow&&e.origin===window.location.origin&&e.data?.type==='customli:printer-ready')send()};
   window.addEventListener('message',ready);send();
   return()=>window.removeEventListener('message',ready);
  }
 },[printerAction,screen,saved?.device.mode]);
 const [showDeviceMenu,setShowDeviceMenu]=useState(false);
 const [stagedUpdate,setStagedUpdate]=useState(null);
 const [launcherTab,setLauncherTab]=useState('home');
 const openDashboard=async(target)=>{const closeShift=typeof target==='string'&&/^[a-zA-Z0-9-]{1,80}$/.test(target)?target:null;if(staffSession&&!closeShift){setError('This staff account does not have Dashboard access.');return;}setError('');try{const handoff=await request(AUTH+'/browser-handoff',saved?.token||accountToken.current,{});await window.Capacitor.Plugins.ExternalNavigation.openDashboard({handoffCode:handoff.code,...(closeShift?{closeShift}:{})})}catch(e){setError(e.message||'Could not open dashboard in your browser.')}};
 const openSupport=async()=>{setError('');try{await window.Capacitor.Plugins.ExternalNavigation.openSupport()}catch(e){setError(e.message||'Could not open support in your browser.')}};
 useEffect(()=>{const handler=e=>{if(e.source!==document.querySelector('iframe')?.contentWindow||e.origin!==window.location.origin||e.data?.type!=='customli:open-dashboard')return;openDashboard(e.data.closeShift)};window.addEventListener('message',handler);return()=>window.removeEventListener('message',handler)},[saved?.token,staffSession]);
 const accountToken=useRef(''),accountId=useRef(''),sessionExpiresAt=useRef(''),installationId=useRef('');
 useEffect(()=>{
  const bridge=window.Capacitor?.Plugins?.UpdateIdentity;
  if(!UPDATE_PUBLIC_KEY||!bridge||!installationId.current||!['setup','mode'].includes(screen))return;
  let active=true,running=false;const check=async()=>{if(running)return;running=true;try{
   const runtime=await bridge.read();const envelope=await request(manifestUrl(environment));
   const verified=await verifyStagedManifest(envelope,{publicKey:UPDATE_PUBLIC_KEY,runtime,environment,installationId:installationId.current});
   if(active)setStagedUpdate(verified.eligible?verified.release:null);
  }catch{if(active)setStagedUpdate(null)}finally{running=false}};
  void check();const timer=setInterval(check,6*60*60*1000);return()=>{active=false;clearInterval(timer)};
 },[screen]);
 const updateHold=updateDisposition(stagedUpdate,{mode:saved?.device?.mode,operating:screen==='mode'}); // no verified idle/queue/handoff proof yet
 const updateNotice=stagedUpdate&&updateHold.holds.includes('release_expired')===false?<p role="status"><LocaleText text="Update available"/> · {stagedUpdate.versionName}<br/><LocaleText text="Continue using Customli. Installation requires a safe device handoff and manager confirmation."/></p>:null;
 const persist=async next=>{await deviceStore().save({credential:JSON.stringify(next)});setSaved(next);};
 const registerDevice=async next=>{const result=await request(AUTH+'/devices/register',next.token,{installationId:installationId.current,name:next.device.name||'POS tablet',mode:next.device.mode,locationId:next.device.locationId,station:next.device.station||'Expo',posDeviceId:next.device.posDeviceId||undefined,version:VERSION});return{...next,deviceToken:result.token,device:{...result.device,installationId:installationId.current}}};
 const open=async next=>{if(saved?.device&&['id','tenantId','locationId','mode','station'].some(key=>saved.device[key]!==next.device[key]))clearKitchenCache();await persist(next);sessionStorage.setItem('customli-platform-session',next.token);sessionStorage.setItem('v5_token',next.token);sessionStorage.setItem('customli-device-id',next.device.id);sessionStorage.setItem('customli-location-id',next.device.locationId);sessionStorage.setItem('customli-installation-id',installationId.current);sessionStorage.setItem('customli-mode',next.device.mode);if(next.deviceToken)sessionStorage.setItem('customli-device-token',next.deviceToken);sessionStorage.setItem('customli-kds-'+environment+'-device-token',next.token);sessionStorage.setItem('customli-native-scope',[next.device.tenantId,next.device.locationId,next.device.id].join(':'));setScreen('mode');};
 const revoke=async message=>{const discovery=window.Capacitor?.Plugins?.DeviceDiscovery;if(discovery)await discovery.stop().catch(()=>{});clearKitchenCache();await deviceStore()?.clear();sessionStorage.clear();setSaved(null);setScreen('login');setError(message);};
 useEffect(()=>{let active=true;(async()=>{try{
  if(!window.Capacitor?.isNativePlatform?.()||!deviceStore())throw Error('Install the Customli Android application.');
  const state=await deviceStore().read();installationId.current=state.installationId;
  if(!state.credential){if(active)setScreen('login');return;}
  const next=JSON.parse(state.credential);
  try{const me=await request(AUTH+'/me',next.token);if(active){if(me.mustChangeCredential){await revoke('Sign in to change your temporary credential.');return}setStaffSession(me.operationalOnly===true||!dashboardAllowed(me));const registered=next.deviceToken?next:await registerDevice(next);await open(registered);}}
  catch(error){if(!active)return;if(error.status===401){try{if(next.deviceToken)await request(AUTH+'/devices/self',next.deviceToken);const resumable={...next,token:''};await deviceStore().save({credential:JSON.stringify(resumable)});setSaved(resumable);setScreen('login');setError('Your account session expired. Sign in again; this device setup is saved.');}catch{await revoke('This device registration has ended. Sign in again to set it up.');}}
   else if(error.status===403)await revoke('Your session has ended. Sign in again.');
   else if(Date.parse(next.expiresAt)>Date.now()&&next.device?.mode==='POS'){await open(next);setReconnecting(true)}else{setSaved(next);setScreen('connection');setError('Connect to verify your account.');}}
 }catch(error){if(active){setError(error.message);setScreen('unavailable');}}})();return()=>{active=false};},[]);
 useEffect(()=>{if(screen!=='mode'||!saved)return;const timer=setInterval(async()=>{
  if(Date.parse(saved.expiresAt)<=Date.now()){await revoke('Your session has expired. Sign in again.');return;}
  try{const me=await request(AUTH+'/me',saved.token);if(me.mustChangeCredential){await revoke('Sign in to change your temporary credential.');return}if(saved.deviceToken)await request(AUTH+'/devices/heartbeat',saved.deviceToken,{version:VERSION});setStaffSession(me.operationalOnly===true||!dashboardAllowed(me));setReconnecting(false);}
  catch(error){if(error.status===401||error.status===403)await revoke('Your session has ended. Sign in again.');else setReconnecting(true);}
 },15000);return()=>clearInterval(timer);},[screen,saved]);
  useEffect(()=>{if(screen!=='setup'||mode!=='CDS'||!locationId||!accountToken.current)return;
  const location=locations.find(x=>x.id===locationId);if(!location)return;
  let active=true;
  request(POS_API+'/display/terminals',accountToken.current,undefined,
   {locationId,installationId:installationId.current,mode:'CDS'}).then(rows=>{
    if(active){setDevices(rows);setPosDeviceId(rows.length===1?rows[0].id:'');}
   }).catch(error=>{if(active)setError(error.message)});
  return()=>{active=false};
 },[screen,mode,locationId,locations]);
 const signIn=async (login,credential)=>{
  setSessionNotice('');setRegistrationDenied(false);
  if(login.mustChangeCredential){setFirstLogin(login);setCurrentCredential(credential||'');setNewPassword('');setConfirmPassword('');setPasswordError('');setScreen('first-login');return;}
  const identity=await request(AUTH+'/me',login.token);
  setSetupIdentity(identity);
  setStaffSession(identity.operationalOnly===true||!dashboardAllowed(identity));
  const choices=await request(AUTH+'/locations',login.token);
  accountToken.current=login.token;
  accountId.current=login.user.id;
  sessionExpiresAt.current=login.expiresAt;
  setLocations(choices);
  setLocationId(choices.length===1?choices[0].id:'');
  if(choices.length===1)setMode(modesFor(choices[0])[0]||'POS');
  if(saved?.accountId===login.user.id&&saved.device&&choices.some(x=>x.id===saved.device.locationId)){
   try{if(saved.deviceToken)await request(AUTH+'/devices/self',saved.deviceToken);const resumed=await registerDevice({...saved,token:login.token,expiresAt:login.expiresAt});await open(resumed);setError('');return;}catch(error){setError('Saved tablet assignment needs review. '+error.message);}
  }
  setError('');
  setScreen('setup');
 };
 const choose=async e=>{e.preventDefault();if(busy)return;setBusy(true);setError('');try{
  const location=locations.find(x=>x.id===locationId);
  if(!location)throw Error('Choose a restaurant');
  if(!canSetUpAt(setupIdentity,location)||registrationDenied){setRegistrationDenied(true);return;}
  if(!modesFor(location).includes(mode))throw Error('This app is not assigned to you at this restaurant');
  if(mode==='CDS'&&!devices.some(x=>x.id===posDeviceId))throw Error('Choose a point of sale');
  const device={installationId:installationId.current,tenantId:location.tenantId,locationId,mode,station:'Expo',posDeviceId:mode==='CDS'?posDeviceId:null};
  const registered=await registerDevice({token:accountToken.current,accountId:accountId.current,expiresAt:sessionExpiresAt.current,device});await open(registered);accountToken.current='';
 }catch(e){if(e.status===403&&/manager access|device management/i.test(e.message)){setRegistrationDenied(true);setError('');}else setError(e.message);}finally{setBusy(false);}};
 const switchApp=async()=>{setShowDeviceMenu(false);setBusy(true);setError('');try{
  const identity=await request(AUTH+'/me',saved.token);
  setSetupIdentity(identity);setRegistrationDenied(false);
  const choices=await request(AUTH+'/locations',saved.token);
  accountToken.current=saved.token;accountId.current=saved.accountId;
  sessionExpiresAt.current=saved.expiresAt;setLocations(choices);
  const location=choices.find(x=>x.id===saved.device.locationId)||(choices.length===1?choices[0]:null);
  const modes=modesFor(location);setLocationId(location?.id||'');setMode(modes.includes(saved.device.mode)?saved.device.mode:modes[0]||'POS');setScreen('setup');
 }catch(error){if(error.status===401||error.status===403)await revoke('Your session has ended. Sign in again.');else setError(error.message);}finally{setBusy(false);}};
 const pairedSetup=screen==='setup'&&!!saved?.device&&!!saved.token&&accountToken.current===saved.token&&accountId.current===saved.accountId;
 const forgetSetup=notice=>{
  // A fresh setup login has not saved a device credential, mounted POS/KDS, or changed its native store.
  // Leave any prior device setup and local business data untouched. Discard only this account session.
  accountToken.current='';accountId.current='';sessionExpiresAt.current='';
  sessionStorage.clear();setSetupIdentity(null);setLocations([]);setDevices([]);setLocationId('');setPosDeviceId('');setMode('POS');setLauncherTab('home');setRegistrationDenied(false);setStaffSession(false);setError('');setSessionNotice(notice);setScreen('login');
 };
 const logout=async()=>{
  if(busy)return;
  setBusy(true);setError('');
  try{
   if(screen==='setup'&&!pairedSetup){
    // The account is authenticated before native registration; saved.token does not exist yet.
    try{if(accountToken.current)await request(AUTH+'/logout',accountToken.current,{});forgetSetup('Signed out.');}
    catch{forgetSetup('Signed out on this device. Server sign-out could not be confirmed.');}
    return;
   }
   // A paired app uses the existing operating-module sign-out, with no new offline clear shortcut.
   if(screen!=='mode'||!saved?.token)return;
   await request(AUTH+'/logout',saved.token,{});await revoke('Signed out.');
  }catch{setError('Connect to sign out of your account.');}
  finally{setBusy(false);}
 };
 const returnToApp=async()=>{if(!pairedSetup||busy)return;setBusy(true);setError('');try{const me=await request(AUTH+'/me',saved.token);if(me.mustChangeCredential)throw Error('Connect to verify your account.');await open(saved);setReconnecting(false);}catch(error){setError(error.message||'Connect to verify your account.');}finally{setBusy(false);}};
 const retry=async()=>{setBusy(true);setError('');try{const me=await request(AUTH+'/me',saved.token);if(me.mustChangeCredential){await revoke('Sign in to change your temporary credential.');return}setStaffSession(me.operationalOnly===true||!dashboardAllowed(me));await open(saved);setReconnecting(false);}catch(e){if(e.status===401||e.status===403)await revoke('Your session has ended. Sign in again.');else setError('Customli is still reconnecting.');}finally{setBusy(false);}};
 if(screen==='mode'&&saved){const device=saved.device;return <div className={styles.operating} data-customli-operating-mode={device.mode}><div className={styles.deviceMenu}><button type="button" aria-label={t("Device settings")} aria-expanded={showDeviceMenu} aria-controls="native-device-actions" onClick={()=>setShowDeviceMenu(v=>!v)}><span aria-hidden="true">⚙</span><span className={styles.deviceMenuLabel}><LocaleText text="Device settings"/></span></button>{showDeviceMenu&&<nav id="native-device-actions" aria-label={t("Device settings")}>{device.mode==='POS'&&<button onClick={()=>{setPrinterAction(true);setShowDeviceMenu(false);document.querySelector('iframe[data-customli-mode="POS"]')?.contentWindow?.postMessage({type:'customli:printer-setup'},window.location.origin)}}><LocaleText text={"Printer settings"}/></button>}<button onClick={switchApp} disabled={busy}><LocaleText text={"Home / Switch app"}/></button><button onClick={openDashboard} disabled={busy}><LocaleText text={"Dashboard ↗"}/></button><button onClick={logout} disabled={busy}><LocaleText text={"Sign out"}/></button>{updateNotice}</nav>}</div>{printerAction&&device.mode!=='POS'&&<div className={styles.connection}><button onClick={switchApp}><LocaleText text={"Choose POS for printer setup"}/></button></div>}{nearby.length>0&&device.mode!=='CDS'&&<div className={styles.discovery}>{nearby.length} nearby registered {nearby.length===1?'device':'devices'}</div>}{error&&<div className={styles.connection} role="alert">{t(error)}</div>}{reconnecting&&device.mode!=='CDS'&&<div className={styles.connection}><LocaleText text={"Reconnecting to Customli"}/></div>}{device.mode==='CDS'?<CustomerDisplay token={saved.token} device={device}/>:<iframe data-customli-mode={device.mode} key={device.mode+':'+(device.station||'')} title={t(device.mode==='POS'?'Point of sale':'Kitchen display')} src={device.mode==='POS'?'./pos/index.html':'./kds/index.html'} className={styles.frame}/>}</div>;}
 if(screen==='first-login'&&firstLogin){
  const rotate=async e=>{
   e.preventDefault();
   if(newPassword!==confirmPassword){setPasswordError('The new passwords do not match.');return}
   if(newPassword===currentCredential){setPasswordError('Choose a password different from your temporary credential.');return}
   if(newPassword.length<8||newPassword.length>128||!/[a-z]/.test(newPassword)||!/[A-Z]/.test(newPassword)||!/[0-9]/.test(newPassword)){setPasswordError('Use at least 8 characters, with a lowercase letter, an uppercase letter and a number.');return}
   setBusy(true);setPasswordError('');
   try{
    await request(AUTH+'/profile/password',firstLogin.token,{currentPassword:currentCredential,password:newPassword});
    setCurrentCredential('');setNewPassword('');setConfirmPassword('');setFirstLogin(null);
    try{await signIn({...firstLogin,mustChangeCredential:false});}
    catch(error){setError(error.message);setScreen('login');}
   }catch(error){setPasswordError(error.message)}finally{setBusy(false)}
  };
  return <div className={styles.modalOverlay} role="dialog" aria-modal="true" aria-label={t("Set your password")}><div className={styles.modalCard}>
   <h2><LocaleText text={"Set your password"}/></h2><p><LocaleText text={"Create a password to use for the Dashboard and Customli app."}/></p><p><LocaleText text={"Use at least 8 characters, including a lowercase letter, an uppercase letter and a number."}/></p>
   <form onSubmit={rotate}><FirstPasswordField value={newPassword} onChange={e=>setNewPassword(e.target.value)}/>
   <FirstPasswordField confirmation value={confirmPassword} onChange={e=>setConfirmPassword(e.target.value)}/>
   {passwordError&&<p className={styles.error} role="alert">{t(passwordError)}</p>}<button type="submit" disabled={busy}>{t(busy?'Saving…':'Save password')}</button></form></div></div>;
 }
 if(screen==='login')return <DashboardLogin onLogin={signIn} call={(path,body)=>request(AUTH+path,'',body)} sessionMessage={error} sessionNotice={sessionNotice}/>;
 if(screen==='setup'){
 const needsManager=!!selectedLocation&&(!canSetUpAt(setupIdentity,selectedLocation)||registrationDenied);
 const name=setupIdentity?.displayName||setupIdentity?.username||'';
 const label=pairedSetup?'Return to application':'Switch account';
 const available=[
  ['POS','Point of sale','Orders, payments and receipts',Receipt],
  ['KDS','Kitchen display','Live kitchen order management',UtensilsCrossed],
  ['CDS','Customer display','Customer-facing order status',Monitor]];
 return <main className={styles.launcher}>
 <aside className={styles.launchSidebar}><div className={styles.launchBrand}><img src="./brand/customli-login-logo.svg" alt="Customli"/><strong>Customli</strong></div><nav aria-label={t("Application navigation")}>
 <button type="button" className={launcherTab==='home'?styles.selected:''} onClick={()=>setLauncherTab('home')}><House size={18} aria-hidden="true"/><LocaleText text="Home"/></button>
 {!staffSession&&<button type="button" onClick={openDashboard}><LayoutDashboard size={18} aria-hidden="true"/><LocaleText text="Dashboard"/><span aria-hidden="true">↗</span></button>}
 <button type="button" className={launcherTab==='printer'?styles.selected:''} onClick={()=>setLauncherTab('printer')}><Printer size={18} aria-hidden="true"/><LocaleText text="Printer setup"/></button>
 <button type="button" onClick={openSupport}><LifeBuoy size={18} aria-hidden="true"/><LocaleText text="Support"/><span aria-hidden="true">↗</span></button></nav>
 <div className={styles.launchFooter}><small>Customli {VERSION}</small>{updateNotice}</div></aside>
 <section className={styles.launchContent}><div className={styles.launchToolbar}><span className={environment==='test'?styles.testBadge:styles.productionBadge} role="status" aria-label={t(environment==='test'?'Test environment':'Production')}>{t(environment==='test'?'TEST':'Production')}</span><LanguageControl/><button type="button" className={styles.switchAccount+(needsManager?" "+styles.switchPrimary:"")} onClick={pairedSetup?returnToApp:logout} disabled={busy}>{pairedSetup?<ArrowLeft size={18} aria-hidden="true"/>:<LogOut size={18} aria-hidden="true"/>}<span>{t(label)}</span></button></div>
 <header className={styles.launchHeader}><div><h1>{t(launcherTab==='home'?'Welcome to Customli':'Printer setup')}</h1>{name&&<p className={styles.accountLine}>{name}{selectedLocation?.role?' · '+t(selectedLocation.role):''}</p>}</div></header>
 {pairedSetup&&<p className={styles.setupNote}><LocaleText text="Return to the application and finish any activity before signing out."/></p>}
 {error&&<p className={styles.error} role="alert"><CircleAlert size={17} aria-hidden="true"/><span>{t(error)}</span></p>}
 {launcherTab==='home'?<form className={styles.launchForm} onSubmit={choose}><h2><LocaleText text="Open on this device"/></h2><div className={styles.launchFields}><label><LocaleText text="Restaurant"/><Select aria-label={t("Restaurant")} value={locationId} onChange={e=>changeLocation(e.target.value)} required><option value="">{t("Choose restaurant")}</option>{locations.map(x=><option key={x.id} value={x.id}>{x.name}</option>)}</Select></label></div>
 {needsManager&&<div className={styles.permissionNotice} role="status"><CircleAlert size={20} aria-hidden="true"/><div><strong><LocaleText text="This device needs to be set up by an owner or manager."/></strong><p><LocaleText text="Switch account to set up this device."/></p></div></div>}
 <div className={styles.launchTiles} role="group" aria-label={t("Use this device for")}>{available.map(([key,title,description,Icon])=><button key={key} type="button" disabled={busy||needsManager||!availableModes.includes(key)} onClick={()=>setMode(key)} aria-pressed={mode===key} className={mode===key?styles.activeTile:''}><span className={styles.tileIcon}><Icon size={22} aria-hidden="true"/></span><span className={styles.tileCopy}><strong>{t(title)}</strong><span>{t(description)}</span></span>{mode===key&&<Check size={18} aria-hidden="true" className={styles.tileCheck}/>}</button>)}</div>
 {mode==='CDS'&&!needsManager&&<div className={styles.launchFields}><label><LocaleText text="Point of sale"/><Select aria-label={t("Point of sale")} value={posDeviceId} onChange={e=>setPosDeviceId(e.target.value)} required><option value="">{t("Choose point of sale")}</option>{devices.map(x=><option key={x.id} value={x.id}>{x.id}</option>)}</Select></label></div>}
 {!needsManager&&<button className={styles.launchPrimary} disabled={busy||!locationId||!availableModes.includes(mode)||(mode==='CDS'&&!posDeviceId)}>{t(busy?'Opening…':'Open application →')}</button>}</form>:<div className={styles.launchForm}><h2><LocaleText text="Receipt printers"/></h2><p><LocaleText text="Open Point of sale, then choose Settings → Bluetooth printer to discover, test and assign a printer."/></p><button type="button" className={styles.launchPrimary} onClick={()=>{setLauncherTab('home');setMode('POS')}}><LocaleText text="Set up POS printer →"/></button></div>}
 </section></main>;
 }
 return <main className={styles.setup}><section className={styles.card}><img className={styles.logo} src="./brand/customli-login-logo.svg" alt="Customli"/>{screen==='loading'?<p><LocaleText text={"Opening Customli\u2026"}/></p>:screen==='connection'?<><h1><LocaleText text={"Connect to continue"}/></h1><button disabled={busy} onClick={retry}>{t(busy?'Reconnecting…':'Try again')}</button></>:<h1><LocaleText text={"Android setup required"}/></h1>}{error&&<p className={styles.error} role="alert">{t(error)}</p>}<small>Customli {VERSION}</small></section></main>;
}
createRoot(document.querySelector('#app')).render(<App/>);
