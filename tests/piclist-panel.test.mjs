import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPanelServer } from '../piclist/app/panel/server.mjs';

test('provider navigation uses a provider list and saved-profile cards', async () => {
 const html=await readFile(new URL('../piclist/app/panel/index.html',import.meta.url),'utf8');
 const css=await readFile(new URL('../piclist/app/panel/style.css',import.meta.url),'utf8');
 const script=await readFile(new URL('../piclist/app/panel/app.js',import.meta.url),'utf8');
 assert.match(html,/id="provider-grid" class="provider-list"/);
 assert.match(html,/id="provider-form" class="config-card provider-config" hidden/);
 assert.match(html,/<h2 id="provider-title">图床配置<\/h2><a id="provider-doc"/);
 assert.doesNotMatch(html,/凭据仅用于你的服务/);
 assert.doesNotMatch(html,/持久化存储/);
 assert.doesNotMatch(html,/data-view="editor"/);
 assert.ok(html.indexOf('id="preferences-form"')<html.indexOf('id="config-json"'));
 assert.match(css,/\.config-fields-grid,.preferences-grid\{display:grid;grid-template-columns:repeat\(2/);
 assert.match(script,/function renderProviderCards\(\)/);
 assert.match(script,/profileAction\(action,profile\)/);
 assert.match(script,/profileId:editingProfile\?\._id/);
 assert.match(css,/\.profile-utilities/);
 assert.match(css,/\.profile-default-mark/);
 assert.match(script,/profile-utility/);
 assert.match(script,/profile-default/);
 assert.match(html,/id="profile-grid"/);
 assert.match(html,/id="back-profiles"/);
 assert.match(script,/editingProfile\?\.\[field.name\]\?\?field.default/);
 assert.match(script,/if\(name==='preferences'\)\{loadConfig\(\);loadGlobalSettings\(\);/);
});

test('named profile operations preserve identity and manage copies, defaults, and deletion', async () => {
 const { saveNamedProfile, changeProfile: mutateProfile } = await import('../piclist/app/panel/server.mjs');
 const changeProfile=(engine,input)=>mutateProfile(engine,input,['local']);
 const profiles=[
  {_id:'id-one',_configName:'Notes',_createdAt:1,_updatedAt:1,path:'/notes'},
  {_id:'id-two',_configName:'Blog',_createdAt:2,_updatedAt:2,path:'/blog'}
 ];
 const calls={adds:[],updates:[],deletes:[],defaults:[]};let changed=null;
 const engine={configManager:{
  getAllUploaderConfigs:()=>profiles.map(p=>({...p})),
  addUploaderConfig:(id,name,values)=>{calls.adds.push({id,name,values});const p={...values,_id:`new-${calls.adds.length}`,_configName:name,_createdAt:3,_updatedAt:3};profiles.push(p);return {...p};},
  updateUploaderConfig:(id,pid,values)=>{const i=profiles.findIndex(p=>p._id===pid);if(i<0)return false;const p={...values,_id:pid,_createdAt:profiles[i]._createdAt,_updatedAt:4};profiles[i]=p;calls.updates.push({id,pid,values});return true;},
  deleteUploaderConfig:(id,pid)=>{if(pid==='id-two')return true;calls.deletes.push({id,pid});return false;},
  setDefaultConfig:(id,pid)=>{calls.defaults.push({id,pid});return true;}
 },changeCurrentUploader:(id,p)=>{changed={id,p};}};
 const values={path:'/renamed'};
 const saved=saveNamedProfile(engine,{id:'local',profileId:'id-one',name:'Renamed',values});
 assert.equal(saved._id,'id-one');assert.equal(saved._configName,'Renamed');
 assert.equal(calls.updates.length,1);assert.equal(calls.adds.length,0);
 assert.throws(()=>saveNamedProfile(engine,{id:'local',profileId:'id-one',name:'Blog',values}),e=>e.status===409);
 assert.throws(()=>saveNamedProfile(engine,{id:'local',profileId:'missing',name:'New',values}),e=>e.status===404);
 const created=saveNamedProfile(engine,{id:'local',name:'Third',values:{path:'/third'},makeDefault:true});
 assert.equal(created._id,'new-1');assert.deepEqual(calls.defaults.at(-1),{id:'local',pid:'new-1'});assert.deepEqual(changed,{id:'local',p:created});
 const copied=changeProfile(engine,{id:'local',profileId:'id-one',action:'copy'});
 assert.equal(copied._configName,'Renamed（副本）');assert.notEqual(copied._id,'id-one');
 changeProfile(engine,{id:'local',profileId:'id-two',action:'default'});assert.deepEqual(changed,{id:'local',p:profiles.find(p=>p._id==='id-two')});
 assert.deepEqual(changeProfile(engine,{id:'local',profileId:'id-two',action:'delete'}),{ok:true});
 assert.throws(()=>changeProfile(engine,{id:'local',profileId:'id-one',action:'delete'}),e=>e.status===409);
 assert.throws(()=>changeProfile(engine,{id:'local',profileId:'missing',action:'copy'}),e=>e.status===404);
});

test('panel protects settings, rejects cross-origin writes and preserves original upload API authentication', async () => {
 const dir=await mkdtemp(join(tmpdir(),'piclist-panel-'));
 let saved=null, action=null;
 const server=createPanelServer({key:'Example_Key_123456789',dataDir:dir,backendPort:1,adapter:{getState:async()=>({current:'local',providers:[]}),saveProvider:async v=>{saved=v;},changeProfile:async v=>{action=v;return {ok:true};}}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base=`http://127.0.0.1:${server.address().port}`;
 try {
  assert.equal((await fetch(base+'/api/state')).status,401);
  assert.equal((await fetch(base+'/upload',{method:'POST',body:'{}'})).status,401);
  assert.equal((await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:'wrong'})})).status,401);
  const login=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:'Example_Key_123456789'})});
  assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];
  assert.match(login.headers.get('set-cookie'),/HttpOnly/);
  assert.equal((await fetch(base+'/api/state',{headers:{cookie}})).status,200);
  assert.equal((await fetch(base+'/api/provider',{method:'PUT',headers:{cookie,origin:'http://evil.test','Content-Type':'application/json'},body:'{}'})).status,403);
  const update=await fetch(base+'/api/provider',{method:'PUT',headers:{cookie,origin:base,'Content-Type':'application/json'},body:JSON.stringify({id:'local',values:{path:'/root/.piclist/uploads'}})});
  assert.equal(update.status,200);assert.equal(saved.id,'local');
  assert.equal((await fetch(base+'/api/profile',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,401);
  assert.equal((await fetch(base+'/api/profile',{method:'POST',headers:{cookie,origin:'http://evil.test','Content-Type':'application/json'},body:'{}'})).status,403);
  const mutation=await fetch(base+'/api/profile',{method:'POST',headers:{cookie,origin:base,'Content-Type':'application/json'},body:JSON.stringify({id:'local',profileId:'fixed-id',action:'copy'})});
  assert.equal(mutation.status,200);assert.deepEqual(action,{id:'local',profileId:'fixed-id',action:'copy'});

  assert.equal((await fetch(base+'/api/history',{headers:{cookie}})).status,200);
  assert.equal((await fetch(base+'/api/logout',{method:'POST',headers:{cookie,origin:base}})).status,200);
  assert.equal((await fetch(base+'/api/state',{headers:{cookie}})).status,401);
 } finally {await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('list defaults normalize upstream display labels to actual stored option values', async () => {
 const { normalizeField } = await import('../piclist/app/panel/server.mjs');
 const field=normalizeField({name:'permission',type:'list',default:'private(default)',choices:[{name:'private(default)',value:0},{name:'public',value:1}]});
 assert.equal(field.default,0);
 assert.equal(normalizeField({...field,default:'unknown'}).default,0);
 assert.equal(normalizeField({...field,default:1}).default,1);
});

test('API key startup waits for installation callback and preserves existing credentials', async () => {
 const { readApiKey } = await import('../piclist/app/panel/server.mjs');
 const { writeFile } = await import('node:fs/promises');
 const dir=await mkdtemp(join(tmpdir(),'piclist-key-'));
 const file=join(dir,'server.env');
 try {
  const waiting=readApiKey({file,timeoutMs:2000,intervalMs:10});
  await writeFile(file,'PICLIST_KEY=Retained_Key_12345678\n');
  assert.equal(await waiting,'Retained_Key_12345678');
  assert.equal(await readApiKey({file,timeoutMs:0}),'Retained_Key_12345678');
  assert.equal(await readApiKey({key:'Explicit_Key_12345678'}),'Explicit_Key_12345678');
  await assert.rejects(readApiKey({file:join(dir,'missing'),timeoutMs:0}),/Timed out/);
 } finally {await rm(dir,{recursive:true,force:true});}
});

test('Obsidian upload CORS allows its app origin without exposing management APIs or bypassing keys', async () => {
 const dir=await mkdtemp(join(tmpdir(),'piclist-cors-'));
 const server=createPanelServer({key:'Example_Key_123456789',dataDir:dir,backendPort:1,adapter:{}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base=`http://127.0.0.1:${server.address().port}`;
 try {
  const origin='app://obsidian.md';
  const preflight=await fetch(base+'/upload',{method:'OPTIONS',headers:{origin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type'}});
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get('access-control-allow-origin'),origin);
  assert.equal(preflight.headers.get('access-control-allow-credentials'),null);
  const missing=await fetch(base+'/upload',{method:'POST',headers:{origin},body:'empty'});
  assert.equal(missing.status,401);
  assert.equal(missing.headers.get('access-control-allow-origin'),origin);
  const other=await fetch(base+'/upload',{method:'OPTIONS',headers:{origin:'https://evil.example','Access-Control-Request-Method':'POST'}});
  assert.equal(other.headers.get('access-control-allow-origin'),null);
  const management=await fetch(base+'/api/state',{headers:{origin}});
  assert.equal(management.headers.get('access-control-allow-origin'),null);
 } finally {await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});

test('JSON editor rejects invalid input and stale revisions, backs up the previous config', async () => {
 const { createConfigStore }=await import('../piclist/app/panel/server.mjs');
 const { readFile, writeFile, readdir }=await import('node:fs/promises');
 const dir=await mkdtemp(join(tmpdir(),'piclist-editor-'));const file=join(dir,'data.json');
 await writeFile(file,'{"picBed":{"current":"local"}}');let reloads=0;
 const store=createConfigStore(file,async()=>{reloads++;});
 try {
  const original=await store.getConfig();
  await assert.rejects(store.saveConfig({text:'{',revision:original.revision}),/JSON/);
  await assert.rejects(store.saveConfig({text:'[]',revision:original.revision}),/对象/);
  await assert.rejects(store.saveConfig({text:'{"__proto__":{}}',revision:original.revision}),/不允许/);
  assert.equal((await readdir(dir)).length,1);
  const saved=await store.saveConfig({text:'{"picBed":{"current":"github"}}',revision:original.revision});
  assert.equal(await readFile(join(dir,saved.backup),'utf8'),original.text);assert.equal(reloads,1);
  await assert.rejects(store.saveConfig({text:'{}',revision:original.revision}),e=>e.status===409);
  assert.equal(JSON.parse(await readFile(file,'utf8')).picBed.current,'github');
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('upload query reaches upstream unchanged and configuration APIs require a session', async () => {
 const http=await import('node:http');let received;
 const upstream=http.createServer((req,res)=>{received=new URL(req.url,'http://test');req.resume();req.on('end',()=>{res.setHeader('Content-Type','application/json');res.end('{"success":true,"result":[]}');});});
 await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
 const dir=await mkdtemp(join(tmpdir(),'piclist-routing-'));const key='RoutingTestKey123456';
 const server=createPanelServer({key,dataDir:dir,backendPort:upstream.address().port,adapter:{getConfig:async()=>({text:'{}',revision:'test'})}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
 try {
  for(const path of ['/api/config','/api/preferences']) assert.equal((await fetch(base+path)).status,401);
  const query=new URLSearchParams({key,picbed:'local',configName:'笔记 & Blog'});
  assert.equal((await fetch(base+'/upload?'+query,{method:'POST',body:'file'})).status,200);
  assert.equal(received.searchParams.get('configName'),'笔记 & Blog');assert.equal(received.searchParams.get('picbed'),'local');
 } finally {await new Promise(r=>server.close(r));await new Promise(r=>upstream.close(r));await rm(dir,{recursive:true,force:true});}
});


test('proxy-only uploader retains 205 successful uploads in the authenticated history API', async t => {
 const dir = await mkdtemp(join(tmpdir(), 'piclist-proxy-history-'));
 const key = 'Example_Key_123456789';
 let upload = 0;
 const backend = createServer((req, res) => {
  req.resume();
  req.on('end', () => res.end(JSON.stringify({ success: true, result: [`https://example.test/files/${++upload}.txt`] })));
 });
 await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
 const server = createPanelServer({ key, dataDir: dir, backendPort: backend.address().port, adapter: {} });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 t.after(async () => {
  await Promise.all([server, backend].map(http => new Promise(resolve => http.close(resolve))));
  await rm(dir, { recursive: true, force: true });
 });
 const base = `http://127.0.0.1:${server.address().port}`;
 for (let index = 0; index < 205; index++) {
  const response = await fetch(base + '/upload?key=' + key, { method: 'POST', body: '{}' });
  assert.equal(response.status, 200);
  await response.json();
 }
 assert.equal((await fetch(base + '/api/history')).status, 401);
 const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
 const cookie = login.headers.get('set-cookie').split(';')[0];
 const page = url => fetch(base + url, { headers: { cookie } }).then(response => response.json());
 const recent = await page('/api/history?limit=2');
 assert.equal(recent.total ?? recent.items.length, 205);
 assert.equal(recent.items.length, 2);
 assert.equal(recent.items[0].name, '205.txt');
 const older = await page('/api/history?limit=2&cursor=' + encodeURIComponent(recent.nextCursor));
 assert.deepEqual(older.items.map(item => item.name), ['203.txt', '202.txt']);
});
