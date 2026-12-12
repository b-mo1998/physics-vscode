export type ProjectPin={uri:string,path:string,label:string};
export function insideFolder(child:string,parent:string){const root=parent.replace(/\/+$/,'')||'/';return child===root||child.startsWith(root==='/'?'/':root+'/');}
/** Recover legacy remote pins only from an unambiguous remote parent; preserve real local folders. */
export function repairRemotePins(pins:ProjectPin[],localExists:(folder:string)=>boolean):ProjectPin[]{
 return pins.map(pin=>{
  let uri:URL;try{uri=new URL(pin.uri);}catch{return pin;}
  if(uri.protocol!=='file:'||localExists(decodeURIComponent(uri.pathname)))return pin;
  const folder=decodeURIComponent(uri.pathname);
  const parents=pins.flatMap(p=>{try{const u=new URL(p.uri);return u.protocol==='vscode-remote:'&&decodeURIComponent(u.host).startsWith('ssh-remote+')&&insideFolder(folder,decodeURIComponent(u.pathname))?[u]:[];}catch{return [];}});
  if(!parents.length||new Set(parents.map(p=>p.host)).size!==1)return pin;
  const remote=new URL(parents[0].toString());remote.pathname=uri.pathname;
  return {...pin,uri:remote.toString(),path:folder};
 });
}
