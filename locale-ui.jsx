import React,{useSyncExternalStore,useLayoutEffect,useState,useEffect} from 'react';
import {allowedLanguages,validLocale,translate,preferenceKey,languageOptions} from './locale-catalog.mjs';
const apiBase=import.meta.env.VITE_API_BASE||'';
const environment=apiBase.includes('/v5-test')||import.meta.env.BASE_URL?.includes('-test')?'test':'production';
let key=preferenceKey(null,null,environment),enabled,defaultLocale='en',listeners=new Set();
function read(k){try{return localStorage.getItem(k)}catch{return null}}
let selectedOverride=read(key);
function current(){const preference=selectedOverride;return preference&&allowedLanguages(enabled).some(x=>x.code===preference)?preference:validLocale(defaultLocale,enabled)}
let state={language:current(),options:allowedLanguages(enabled)};
function emit(){state={language:current(),options:allowedLanguages(enabled)};document.documentElement.lang=state.language;document.documentElement.dir=state.options.find(x=>x.code===state.language)?.dir||'ltr';for(const listen of listeners)listen()}
function subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener)}
function snapshot(){return state}
export function useLocale(){
 const {language,options}=useSyncExternalStore(subscribe,snapshot,snapshot);
 return {language,options,t:text=>translate(language,text)};
}
export function useLocaleScope(tenantId,userId,tenantPolicy){
 const nextEnabled=Array.isArray(tenantPolicy)?tenantPolicy:tenantPolicy?.enabledLocales;
 const nextDefault=Array.isArray(tenantPolicy)?'en':tenantPolicy?.defaultLocale;
 const enabledKey=JSON.stringify(nextEnabled||null);
 useLayoutEffect(()=>{
  const nextKey=preferenceKey(tenantId,userId,environment);if(key!==nextKey){key=nextKey;selectedOverride=read(key)} enabled=nextEnabled;defaultLocale=validLocale(nextDefault,enabled);emit();
 },[tenantId,userId,enabledKey,nextDefault]);
}
export function LanguageControl(){
 const {language,options,t}=useLocale();
 return <label className="locale-control" style={{display:'inline-flex',alignItems:'center',gap:6,maxWidth:'100%',fontSize:12,fontWeight:600,flexShrink:0}}><span aria-hidden="true">🌐</span><select aria-label={t('Language')} title={t('Language')} value={language} onChange={event=>{
  const next=event.target.value;
  if(next==='__default'){selectedOverride=null;try{localStorage.removeItem(key)}catch{}}
  else if(options.some(x=>x.code===next)){selectedOverride=next;try{localStorage.setItem(key,next)}catch{}}
  emit();
 }} style={{width:104,maxWidth:'100%',minHeight:36,border:'1px solid #aeb7bf',borderRadius:6,background:'#fff',color:'#20272e',padding:'4px 6px',font:'inherit'}}>{options.map(option=><option key={option.code} value={option.code}>{option.label}</option>)}<option value="__default">{t('Use restaurant default')}</option></select></label>;
}
export function LanguageSettings({policy,save}){
 const {t}=useLocale();const [checked,setChecked]=useState(policy?.enabledLocales||[]),[chosen,setChosen]=useState(policy?.defaultLocale||'en'),[status,setStatus]=useState(''),[busy,setBusy]=useState(false);
 useEffect(()=>{setChecked(policy?.enabledLocales||[]);setChosen(policy?.defaultLocale||'en')},[policy]);
 if(!policy?.canManage)return null;
 function toggle(code,on){const next=on?[...checked,code]:checked.filter(x=>x!==code);setChecked(next);if(!next.includes(chosen))setChosen('en')}
 return <section className="account-panel language-settings" aria-label={t('Restaurant languages')}><h2>{t('Restaurant languages')}</h2><p>{t('Choose which languages staff can use and the default for this restaurant. English is always available as a fallback.')}</p><fieldset disabled={busy}><legend>{t('Enabled languages')}</legend>{languageOptions.map(x=><label key={x.code} style={{display:'flex',alignItems:'center',gap:8,padding:'8px 0'}}><input type="checkbox" checked={checked.includes(x.code)} disabled={x.code==='en'} onChange={e=>toggle(x.code,e.target.checked)}/>{x.label}</label>)}</fieldset><label>{t('Default language')} <select aria-label={t('Default language')} disabled={busy} value={chosen} onChange={e=>setChosen(e.target.value)}>{languageOptions.filter(x=>checked.includes(x.code)).map(x=><option key={x.code} value={x.code}>{x.label}</option>)}</select></label><button className="soft-button" type="button" disabled={busy} onClick={async()=>{setBusy(true);setStatus('');try{await save({enabledLocales:checked,defaultLocale:chosen,revision:policy.revision});setStatus(t('Language settings saved'))}catch(e){setStatus(e.message||t('Could not save language settings'))}finally{setBusy(false)}}}>{t('Save language settings')}</button>{status&&<p role="status">{status}</p>}</section>
}
export function LocaleText({text}){const {t}=useLocale();return t(text)}
