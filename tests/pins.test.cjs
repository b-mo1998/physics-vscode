const {test}=require('node:test');const assert=require('node:assert/strict');
require('esbuild').buildSync({entryPoints:['extension-hpc/src/pins.ts'],bundle:true,platform:'node',outfile:'build/pins.cjs'});
const {repairRemotePins}=require('../build/pins.cjs');
const parent={uri:'vscode-remote://ssh-remote%2Bphysics-hpc3/dfs6b/pub/user/vasp',path:'/dfs6b/pub/user/vasp',label:'vasp'};
const broken={uri:'file:///dfs6b/pub/user/vasp/oldMatter/graphene',path:'/dfs6b/pub/user/vasp/oldMatter/graphene',label:'graphene'};
test('repairs the legacy child pin and remains idempotent',()=>{const fixed=repairRemotePins([parent,broken],()=>false);assert.equal(fixed[1].uri,'vscode-remote://ssh-remote%2Bphysics-hpc3/dfs6b/pub/user/vasp/oldMatter/graphene');assert.equal(fixed[1].label,'graphene');assert.deepEqual(repairRemotePins(fixed,()=>false),fixed);});
test('does not convert existing local folders, adjacent paths or ambiguous hosts',()=>{assert.deepEqual(repairRemotePins([parent,broken],()=>true),[parent,broken]);const adjacent={...broken,uri:'file:///dfs6b/pub/user/vasp-other/a'};assert.deepEqual(repairRemotePins([parent,adjacent],()=>false),[parent,adjacent]);const other={...parent,uri:parent.uri.replace('physics-hpc3','other-host')};assert.deepEqual(repairRemotePins([parent,other,broken],()=>false),[parent,other,broken]);});
