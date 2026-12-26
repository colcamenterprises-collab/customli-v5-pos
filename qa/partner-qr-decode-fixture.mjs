import assert from 'node:assert/strict';
// Pristine QR Model 2 matrix decoder for synthetic ASCII URLs, versions 1–6, level M.
// Independent of the production QR encoder; declines damaged modules, other modes/versions.
export function decodeFixtureQr(matrix){
 const n=matrix.length,v=(n-17)/4;assert(Number.isInteger(v)&&v>=1&&v<=6);
 assert(matrix.every(row=>row.length===n&&row.every(bit=>typeof bit==='boolean')));
 let format=0;
 for(let i=0;i<15;i++)if(i<8?matrix[8][n-1-i]:matrix[n-15+i][8])format|=1<<i;
 let payload;for(let mask=0;mask<8;mask++){let code=mask<<10;for(let bit=14;bit>=10;bit--)if(code&(1<<bit))code^=0x537<<(bit-10);if((((mask<<10)|code)^0x5412)===format)payload=mask}
 assert.notEqual(payload,undefined,'QR format must encode level M and valid mask');
 const ignore=(r,c)=>(r<9&&c<9)||(r<9&&c>=n-8)||(r>=n-8&&c<9)||r===6||c===6||(v>1&&Math.abs(r-(n-7))<=2&&Math.abs(c-(n-7))<=2);
 const mask=(r,c)=>[()=>((r+c)%2===0),()=>r%2===0,()=>c%3===0,()=>((r+c)%3===0),()=>((Math.floor(r/2)+Math.floor(c/3))%2===0),()=>((r*c)%2+(r*c)%3===0),()=>(((r*c)%2+(r*c)%3)%2===0),()=>(((r+c)%2+(r*c)%3)%2===0)][payload]();
 const bits=[];let up=true;for(let c=n-1;c>0;c-=2){if(c===6)c--;for(let i=0;i<n;i++){const r=up?n-1-i:i;for(let x=c;x>=c-1;x--)if(!ignore(r,x))bits.push(Number(matrix[r][x]!==mask(r,x)))}up=!up}
 const counts=[[1,16],[1,28],[1,44],[2,32],[2,43],[4,27]][v-1],blocks=Array.from({length:counts[0]},()=>[]);
 for(let i=0;i<counts[0]*counts[1];i++){let b=0;for(let j=0;j<8;j++)b=b*2+bits[i*8+j];blocks[i%counts[0]].push(b)}
 const stream=blocks.flat();let pos=0;
 function take(k){assert(pos+k<=stream.length*8);let result=0;for(let i=0;i<k;i++,pos++)result=result*2+((stream[pos>>3]>>(7-(pos&7)))&1);return result}
 let result='';const alphabet='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
 while(pos+4<=stream.length*8){const mode=take(4);if(!mode)return result;if(mode===4){const count=take(8);for(let i=0;i<count;i++)result+=String.fromCharCode(take(8))}else if(mode===2){let count=take(9);while(count>=2){const k=take(11);result+=alphabet[Math.floor(k/45)]+alphabet[k%45];count-=2}if(count)result+=alphabet[take(6)]}else if(mode===1){let count=take(10);while(count>=3){result+=String(take(10)).padStart(3,'0');count-=3}if(count)result+=String(take(count===2?7:4)).padStart(count,'0')}else assert.fail('Unsupported fixture QR segment: '+mode)}
 return result
}
