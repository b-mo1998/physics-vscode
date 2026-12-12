const {test}=require('node:test');const assert=require('node:assert/strict');const esbuild=require('esbuild');const {execFileSync}=require('node:child_process');
esbuild.buildSync({entryPoints:['extension-hpc/src/readiness.ts'],bundle:true,platform:'node',outfile:'build/readiness.cjs'});
const {folderProbe,chooseReachableFolder}=require('../build/readiness.cjs');
test('healthy project is used; inaccessible project falls back only to checked home',async()=>{
 const calls=[];const probe=async p=>{calls.push(p);if(p==='/broken')throw Error('timeout');};
 assert.deepEqual(await chooseReachableFolder('/ok','/home',probe),{folder:'/ok',fallback:false});
 assert.deepEqual(await chooseReachableFolder('/broken','/home',probe),{folder:'/home',fallback:true});assert.deepEqual(calls,['/ok','/broken','/home']);
 await assert.rejects(chooseReachableFolder('/broken','/home',async()=>{throw Error('timeout');}),/neither/);
});
test('filesystem probe handles missing .vscode and shell metacharacters literally',()=>{
 const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const root=fs.mkdtempSync(path.join(os.tmpdir(),'physics-probe-'));const folder=path.join(root,"a'b $(false)");fs.mkdirSync(folder);
 try{execFileSync('/bin/sh',['-c',folderProbe(folder)],{timeout:10000});assert.throws(()=>execFileSync('/bin/sh',['-c',folderProbe(path.join(root,'absent'))],{timeout:10000}));}finally{fs.rmSync(root,{recursive:true,force:true});}
});
