declare function acquireVsCodeApi():{postMessage:(x:any)=>void;setState:(x:any)=>void;getState:()=>any};
export const host=typeof acquireVsCodeApi==='function'?acquireVsCodeApi():(window as any).__physicsTestHost;
let sequence=0;const pending=new Map<number,{resolve:(x:any)=>void,reject:(e:Error)=>void}>();
window.addEventListener('message',e=>{const p=pending.get(e.data.id);if(p){pending.delete(e.data.id);e.data.error?p.reject(Error(e.data.error)):p.resolve(e.data.result);}});
export function rpc(method:string,params:any={}):Promise<any>{const id=++sequence;return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});host.postMessage({id,method,params});});}
export const fmt=(value:any,digits=3)=>typeof value==='number'?value.toLocaleString('en-US',{maximumFractionDigits:digits}):value??'—';
