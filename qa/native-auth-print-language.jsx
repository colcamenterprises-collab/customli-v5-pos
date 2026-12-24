import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {LanguageControl} from '../locale-ui.jsx';
import Login from '../dashboard-login.jsx';import PaymentRequest from '../payment-request.jsx';
import '../style.css';
window.calls=[];
const call=async(path,body)=>{window.calls.push({path,body});return path.endsWith('/verify')?{resetToken:'fixture-reset'}:{ok:true}};
const items=[{id:'item-1',quantity:2,price:12345,name:'Cash'}];
const request=async(path,method,body)=>{if(path==='/print/available-printers')return [{id:'printer-1',name:'Test printer'}];window.calls.push({path,method,body});return {image:'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%20width=%2230%22%20height=%2230%22%3E%3C/svg%3E'}};
function Fixture(){const [mode,setMode]=useState('auth');return <><button id="pay" onClick={()=>setMode('pay')}>Payment fixture</button>{mode==='auth'?<Login call={call} onLogin={()=>{}}/>:<><LanguageControl/><PaymentRequest request={request} items={items} channelId="channel-1" discountId="discount-1" mode="Takeaway"/></>}</>}
createRoot(document.getElementById('root')).render(<Fixture/>);
