const $=id=>document.getElementById(id);
let state, selected, busy=false, toastTimer, editingProfile=null;
let activeView='upload', providerEditor, globalEditor, processingEditor, providerSettingsEditor;
let globalRevision, processingRevision, providerSettingsRevision, profileRevision, configDirty=false;
let editorSequence=0, settingsSequence=0, stateSequence=0, configSequence=0, providerDirty=false;
const draftForms=new Set();
let settingsCategory='general';
let sessionEpoch=0;
function setupSettingsCategories(){
 const root=$('preferences-view'),form=$('preferences-form');
 const categories=[
  ['general','通用','M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M12 3v2 M12 19v2 M3 12h2 M19 12h2 M5.6 5.6 7 7 M17 17l1.4 1.4 M5.6 18.4 7 17 M17 7l1.4-1.4'],
  ['sync','同步','M3 11a9 9 0 1 1 2.5 7 M3 4v7h7'],
  ['upload','上传','M7 17H6a4 4 0 0 1 0-8 6 6 0 0 1 12 0 4 4 0 0 1 0 8h-1 M12 21V11 M8 15l4-4 4 4'],
  ['advanced','高级','M4 3h16v6H4z M4 15h16v6H4z M7 6h1 M7 18h1'],
  ['update','更新','M20 7a9 9 0 0 0-15-1L3 9 M3 3v6h6 M4 17a9 9 0 0 0 15 1l2-3 M21 21v-6h-6']
 ];
 const tabs=document.createElement('div');tabs.className='settings-tabs';tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','全局设置分类');
 form.before(tabs);
 for(const [id,label,path] of categories){
  const button=document.createElement('button');button.type='button';button.id=`settings-tab-${id}`;button.dataset.category=id;button.setAttribute('role','tab');button.setAttribute('aria-controls',`settings-${id}`);
  button.innerHTML=`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg><span>${label}</span>`;
  button.addEventListener('click',()=>{settingsCategory=id;applySettingsCategory();});
  button.addEventListener('keydown',event=>{
   const buttons=[...tabs.children],index=buttons.indexOf(button);
   const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:event.key==='ArrowRight'?(index+1)%buttons.length:event.key==='ArrowLeft'?(index+buttons.length-1)%buttons.length:null;
   if(next===null)return;event.preventDefault();buttons[next].click();buttons[next].focus();
  });tabs.append(button);
 }
 for(const [id,label] of categories){
  const panel=document.createElement('section');panel.id=`settings-${id}`;panel.className='settings-category-panel';panel.setAttribute('role','tabpanel');panel.setAttribute('aria-labelledby',`settings-tab-${id}`);panel.tabIndex=0;
  const heading=document.createElement('h2');heading.textContent=id==='update'?'应用程序更新':`${label}设置`;panel.append(heading);
    if(id==='sync')panel.innerHTML+='<div class="settings-status-card"><h3>同步功能</h3><p class="hint">暂无同步设置。</p></div>';
    if(id==='update')panel.innerHTML+='<div class="settings-status-card"><h3>当前内核版本</h3><strong id="settings-core-version"></strong><p class="hint">通过飞牛应用中心或 Docker 镜像更新。</p></div>';
  root.insertBefore(panel,form);
 }
 new MutationObserver(applySettingsCategory).observe($('global-settings'),{childList:true,subtree:true});
 applySettingsCategory();
}
function settingsFieldCategory(key){
 if(key.startsWith('fnosPanel.preferences.')||key==='settings.language')return 'general';
 if(key.startsWith('picBed.')||key.startsWith('buildIn.')||key.startsWith('transformer.'))return 'upload';
 return 'advanced';
}
function applySettingsCategory(){
 const category=settingsCategory,form=$('preferences-form');
 document.querySelectorAll('.settings-tabs [role="tab"]').forEach(button=>{
  const active=button.dataset.category===category;button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;
 });
 for(const id of ['general','sync','upload','advanced','update'])$(`settings-${id}`).hidden=id!==category;
 form.hidden=['sync','update'].includes(category);
 $('preferences-view').querySelector('.editor-section').hidden=category!=='advanced';
 const host=$('global-settings');
 for(const field of host.querySelectorAll(':scope > .form-field,:scope > .form-group > .form-group-fields > .form-field'))field.hidden=settingsFieldCategory(field.dataset.field)!==category;
 for(const group of host.querySelectorAll(':scope > .form-group'))group.hidden=!group.querySelector('.form-group-fields > .form-field:not([hidden])');
 const version=$('settings-core-version');if(version)version.textContent=state?.version?`v${state.version}`:'正在读取版本…';
}
function setBusy(value){busy=value;$('workspace').inert=value;$('workspace').setAttribute('aria-busy',String(value));}
function confirmLeave(){if(!providerDirty&&!configDirty&&!draftForms.size&&!management?.isDirty()&&!cloud?.isDirty())return true;return confirm('有未保存的修改，确定放弃这些修改并继续？');}
function clearDrafts(){providerDirty=false;configDirty=false;draftForms.clear();management?.clearDirty();cloud?.reset();}
function savedResult(result){if(state&&result.revision)state.revision=result.revision;if(result.serviceReady===false){$('service-status').textContent='配置已保存，上传服务未就绪';$('restart-service').hidden=false;toast(result.warning||'配置已保存，但上传服务未就绪',true);}else if(result.serviceReady===true){$('service-status').textContent='服务已连接';$('restart-service').hidden=true;}if(configDirty)$('config-result').textContent='其他设置已更新；JSON 草稿保留，重新加载后才能提交。';}
function setupManagement(){
 const historyNav=document.querySelector('[data-view="history"]');
 for(const [name,label,path] of [['plugins','插件管理','M9 3v6H3v6h6v6h6v-6h6V9h-6V3Z'],['scripts','脚本管理','M8 7l-5 5 5 5 M16 7l5 5-5 5 M14 4l-4 16']]){
  const button=document.createElement('button');button.type='button';button.className='nav';button.dataset.view=name;button.title=label;button.setAttribute('aria-label',label);
  button.innerHTML=`<svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg><span class="nav-label">${label}</span>`;
  historyNav.before(button);
  const section=document.createElement('section');section.id=`${name}-view`;section.className='view';section.hidden=true;
  section.innerHTML=`<div class="page-heading"><h1>${label}</h1></div><div id="${name}-content"></div>`;document.querySelector('.content').append(section);
 }
 const destination=document.querySelector('.destination');
 destination.className='destination';
 destination.innerHTML=`<button id="switch-provider" type="button" class="destination-current" aria-label="编辑当前上传配置"><span class="destination-icon">▣</span><span class="destination-copy"><strong id="current-provider">尚未配置图床</strong><span id="current-profile">尚未配置</span></span><svg class="destination-edit-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17v3Z M14 6l3 3"/></svg></button><span class="destination-check" aria-hidden="true">✓</span><div id="favorite-profiles" class="favorite-profiles" role="group" aria-label="收藏的图床配置" tabindex="0"></div>`;
 const restart=document.createElement('button');restart.id='restart-service';restart.type='button';restart.className='text-button';restart.textContent='重试启动';restart.hidden=true;restart.onclick=async()=>{try{savedResult(await api('/api/service/restart',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}));}catch(error){toast(error.message,true);}};$('service-status').after(restart);
 $('preferences-form').querySelector('.preferences-grid').hidden=true;
 const global=document.createElement('div');global.id='global-settings';$('preferences-form').prepend(global);
 setupSettingsCategories();
 const providerSection=document.createElement('form');providerSection.id='provider-settings-form';providerSection.className='config-card settings-section';
  providerSection.innerHTML='<h2>此图床类型的处理设置</h2><div id="provider-settings"></div><button class="primary" type="submit">保存图床专用设置</button>';$('profile-list').append(providerSection);
  const processing=document.createElement('div');processing.className='settings-section';processing.innerHTML='<h2>此命名配置的处理设置</h2><div id="profile-settings"></div>';$('provider-form').append(processing);
 const save=$('provider-form').querySelector('button[type="submit"]');const saveRow=document.createElement('div');saveRow.className='form-footer';saveRow.append(save);$('provider-form').append(saveRow);
 $('provider-form').addEventListener('input',()=>{providerDirty=true;});
 $('config-json').addEventListener('input',()=>{configDirty=true;});
 window.addEventListener('beforeunload',event=>{if(providerDirty||configDirty||draftForms.size||management.isDirty()||cloud?.isDirty()){event.preventDefault();event.returnValue='';}});
}
let management;
setupManagement();
management=window.PicListManagement.create({api,toast,reloadState:()=>loadState(selected),renderForm:(container,fields,options)=>window.PicListForms.render(container,fields,options),confirmLeave,markDirty:()=>{},onSaved:savedResult});
const uploadHistory=window.PicListHistory.create({
 api,copy,toast,formatLinks,providers:()=>state?.providers||[]
});
let cloud=window.PicListCloud?.create({api,copy,toast});
if(!cloud)cloud={open(){},reset(){},isDirty(){return false;}};
function toast(message,error=false){const el=$('toast');el.textContent=message;el.classList.toggle('error',error);el.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.hidden=true,4500);}
async function api(path,options={}){
 const epoch=sessionEpoch;
 const assertActive=()=>{options.signal?.throwIfAborted();if(epoch!==sessionEpoch)throw new DOMException('请求已失效','AbortError');};
 assertActive();
 let res;try{res=await fetch(path,options);}catch(error){assertActive();throw error;}
 assertActive();
 let data;try{data=await res.json();}catch{assertActive();throw Object.assign(new Error('服务响应异常，请稍后重试'),{status:res.status});}
 assertActive();
 if(res.status===401){if(path==='/api/login')$('key').value='';else showLogin();throw Object.assign(new Error(data.error||'请重新登录'),{status:res.status});}
 if(!res.ok){if(data.serviceReady===false){$('service-status').textContent='上传服务未就绪';$('restart-service').hidden=false;}throw Object.assign(new Error(data.error||'操作失败'),{status:res.status});}return data;
}
function showLogin(){sessionEpoch++;$('login').hidden=false;$('workspace').hidden=true;$('key').value='';$('login-form').querySelector('button[type=submit]').disabled=false;uploadHistory.reset();cloud.reset();}
function view(name){if(name===activeView)return;if(busy){toast('正在保存，请稍候');return;}if(!confirmLeave())return;clearDrafts();editorSequence++;settingsSequence++;if(activeView==='history')uploadHistory.close();if(activeView==='cloud')cloud.reset();activeView=name;document.querySelectorAll('.view').forEach(el=>el.hidden=el.id!==`${name}-view`);document.querySelectorAll('.nav').forEach(el=>el.classList.toggle('active',el.dataset.view===name));$('page-label').textContent={upload:'上传文件',settings:'图床配置',history:'上传记录',cloud:'云端相册',preferences:'通用设置',plugins:'插件管理',scripts:'脚本管理'}[name];if(name==='history')uploadHistory.open();if(name==='cloud')cloud.open();if(name==='preferences'){loadConfig();loadGlobalSettings();}if(name==='settings')showProfiles();if(name==='plugins'||name==='scripts')management.open(name).catch(error=>toast(error.message,true));}
async function loadState(preferredId,preferredName){
 const request=++stateSequence,next=await api('/api/state');if(request!==stateSequence)return;
 const preserveEditor=providerDirty||draftForms.has('provider')||draftForms.has('profile')||(activeView==='settings'&&!$('provider-form').hidden&&!preferredName);
 state=next;state.providers.sort((first,second)=>Number(!!second.profiles?.length)-Number(!!first.profiles?.length));
 $('version').textContent=`PicList-Core ${state.version||''}`;const current=state.providers.find(p=>p.id===state.current);
 applySettingsCategory();
 $('current-provider').textContent=current?.name||'尚未配置图床';$('current-profile').textContent=current?.profiles?.find(profile=>profile._id===current.defaultProfileId)?._configName||'尚未配置';
 renderFavorites();
 $('provider').replaceChildren();for(const provider of state.providers){const opt=document.createElement('option');opt.value=provider.id;opt.textContent=provider.name;$('provider').append(opt);}
 if(!preserveEditor)selected=state.providers.some(provider=>provider.id===preferredId)?preferredId:state.current||state.providers[0]?.id;
 $('provider').value=selected;if(preserveEditor)renderProviderCards();else showProfiles();if(preferredName&&!preserveEditor)await openProfile(preferredName);
 $('output-format').value=state.preferences?.outputFormat||'URL';$('auto-copy').checked=!!state.preferences?.autoCopy;$('encode-url').checked=!!state.preferences?.encodeOutputURL;$('proxy-url').value=state.preferences?.proxy||'';
 if(state.service){$('service-status').textContent=state.service.ready?'服务已连接':'上传服务未就绪';$('restart-service').hidden=state.service.ready;}updateApiAddress();
}
const favoriteKey=(providerId,profileId)=>JSON.stringify([providerId,profileId]);
function resolveFavorite(item){
 const provider=state.providers.find(provider=>provider.id===item.providerId);
 const profile=provider?.profiles?.find(profile=>profile._id===item.profileId);
 return provider&&profile?{provider,profile}:null;
}
function renderFavorites(){
 const container=$('favorite-profiles');if(!container)return;
 const favorites=(Array.isArray(state.favorites)?state.favorites:[]).map(resolveFavorite).filter(Boolean);
 const scroll=container.scrollLeft;
 container.replaceChildren();
 if(!favorites.length){const empty=document.createElement('span');empty.className='favorite-empty';empty.textContent='在「图床配置」中收藏常用配置';container.append(empty);container.scrollLeft=0;return;}
 for(const {provider,profile} of favorites){
  const active=state.current===provider.id&&provider.defaultProfileId===profile._id;
  const button=document.createElement('button');button.type='button';button.className='favorite-profile';button.classList.toggle('active',active);
  button.dataset.favoriteKey=favoriteKey(provider.id,profile._id);
  button.textContent=`${provider.name}-${profile._configName}`;button.disabled=provider.available===false;
  button.setAttribute('aria-pressed',String(active));button.setAttribute('aria-label',`${provider.name} ${profile._configName}${active?'，当前上传配置':''}`);
  button.title=provider.available===false?`${button.textContent} · 图床插件不可用`:active?'当前上传配置':`切换到 ${button.textContent}`;
  button.addEventListener('click',()=>activateSavedProfile(provider,profile,active));container.append(button);
 }
 container.scrollLeft=scroll;
}
async function activateSavedProfile(provider,profile,active){
 if(busy)return;
 if(provider.available===false){toast('此图床依赖的插件不可用，请先在插件管理中修复',true);return;}
 if(active){toast('这已经是当前上传配置');return;}
 const restoreFocus=$('favorite-profiles').contains(document.activeElement);
 setBusy(true);
 try{
  const result=await api('/api/profile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:provider.id,profileId:profile._id,action:'default',revision:state.revision})});
  savedResult(result);await loadState(provider.id);toast(result.warning||(result.serviceReady===false?'配置已保存，但上传服务未就绪':`已切换到 ${provider.name}-${profile._configName}`),result.serviceReady===false);
 }catch(error){toast(error.message,true);}
 finally{
  setBusy(false);
  if(restoreFocus&&!$('workspace').hidden)[...$('favorite-profiles').children].find(button=>button.dataset.favoriteKey===favoriteKey(provider.id,profile._id))?.focus({preventScroll:true});
 }
}
const iconPaths={"upload":"M12 16V3 M7 8l5-5 5 5 M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4","image":"M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z M3 16l6-6 5 5 3-3 4 4 M15 7h.01","settings":"M9 3h6l1 4 4 1v8l-4 1-1 4H9l-1-4-4-1V8l4-1 1-4Z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z","history":"M3 11a9 9 0 1 1 3 7 M3 4v7h7 M12 7v5l3 2","cloud":"M7 19h11a4 4 0 0 0 .3-8 6.5 6.5 0 0 0-12-2A5 5 0 0 0 7 19Z","folder":"M3 7h7l2 3h9v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v2","bucket":"M4 6l2 14h12l2-14 M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0 M7 11c0 7 10 7 10 0","git":"M6 3v12a4 4 0 0 0 4 4h8 M6 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4 M18 17a2 2 0 1 0 0 4 2 2 0 0 0 0-4 M18 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4 M18 7v2a4 4 0 0 1-4 4H6","link":"M10 13a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-2 2 M14 11a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l2-2","globe":"M3 12h18 M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18 M12 3c-5 5-5 13 0 18 5-5 5-13 0-18","server":"M4 3h16v7H4V3Z M4 14h16v7H4v-7Z M7 6h.01 M7 17h.01 M11 6h6 M11 17h6","code":"M8 7l-5 5 5 5 M16 7l5 5-5 5 M14 4l-4 16"};
const providerLogos={local:'local.webp',github:'github.webp',aliyun:'aliyun.webp',tcyun:'tcyun.webp',qiniu:'qiniu.webp',upyun:'upyun.webp',aws:'aws-s3-plist.webp','aws-s3-plist':'aws-s3-plist.webp',imgur:'imgur.webp',smms:'smms.webp',lskyplist:'lskyplist.ico',alistplist:'alistplist.svg',webdavplist:'webdavplist.webp',sftpplist:'sftpplist.webp',piclist:'piclist.png',advancedplist:'piclist.png'};
function providerIcon(id){
 const badge=document.createElement('span');badge.className='provider-icon';badge.setAttribute('aria-hidden','true');
 const file=providerLogos[id];
 if(file){const img=document.createElement('img');img.src=`/logos/${file}`;img.alt='';img.width=22;img.height=22;img.decoding='async';badge.classList.add('brand-logo');badge.append(img);return badge;}
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
 for(const [key,value] of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.8','stroke-linecap':'round','stroke-linejoin':'round'}))svg.setAttribute(key,value);
 const path=document.createElementNS('http://www.w3.org/2000/svg','path');path.setAttribute('d',iconPaths.cloud);svg.append(path);badge.append(svg);return badge;
}
function renderProviderCards(){
 $('provider-grid').replaceChildren();
 for(const provider of state.providers){
  const button=document.createElement('button');button.type='button';button.className='provider-item';button.dataset.provider=provider.id;
  button.classList.toggle('active',provider.id===selected);button.setAttribute('aria-pressed',String(provider.id===selected));
  const icon=providerIcon(provider.id);const name=document.createElement('span');name.className='provider-name';name.textContent=provider.name;button.title=provider.name;
  const count=document.createElement('small');count.textContent=String(provider.profiles?.length||0);button.append(icon,name,count);
  button.addEventListener('click',()=>{if(!confirmLeave())return;clearDrafts();selected=provider.id;$('provider').value=selected;showProfiles();});$('provider-grid').append(button);
 }
}
function showProfiles(){
 editorSequence++;providerDirty=false;draftForms.delete('provider');draftForms.delete('profile');providerEditor=null;processingEditor=null;
 editingProfile=null;$('provider-form').hidden=true;$('profile-list').hidden=false;renderProviderCards();fillProfiles();
 const provider=state.providers.find(p=>p.id===selected);$('profiles-title').textContent=`${provider?.name||'图床'} · 已保存配置`;
 $('profile-grid').replaceChildren();
 for(const profile of provider?.profiles||[]){
  const card=document.createElement('article');card.className='profile-card';card.dataset.profileId=profile._id;
  const button=document.createElement('button');button.type='button';button.className='profile-edit';button.setAttribute('aria-label',`编辑 ${profile._configName}`);
  const name=document.createElement('strong');name.textContent=profile._configName;
  const detail=document.createElement('span');detail.textContent='编辑配置 →';button.append(name,detail);
  button.addEventListener('click',()=>openProfile(profile._configName));card.append(button);
  const utilities=document.createElement('div');utilities.className='profile-utilities';
  const favorite=(Array.isArray(state.favorites)?state.favorites:[]).some(item=>item.providerId===provider.id&&item.profileId===profile._id);
  for(const [action,label,path] of [
   ['copy','复制','<rect x="7" y="7" width="11" height="11" rx="2"/><path d="M15 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>'],
   ['delete','删除','<path d="M3 6h18M8 6V4h8v2m-9 0 1 15h8l1-15M10 10v7m4-7v7"/>'],
   ['favorite',favorite?'取消收藏':'收藏','<path d="m12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.4-5.8-3-5.8 3 1.1-6.4L3.6 9.8l6.5-.9Z"/>']
  ]){
   const control=document.createElement('button');control.type='button';control.className=`profile-utility ${action}`;
   control.innerHTML=`<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;control.setAttribute('aria-label',`${label} ${profile._configName}`);control.title=label;
   if(action==='favorite'){control.classList.toggle('active',favorite);control.setAttribute('aria-pressed',String(favorite));}
   control.addEventListener('click',()=>profileAction(action,profile));utilities.append(control);
  }
  const isDefault=provider.defaultProfileId===profile._id&&state.current===selected;
  const defaultControl=document.createElement('button');defaultControl.type='button';defaultControl.className='profile-default';defaultControl.disabled=isDefault;defaultControl.setAttribute('aria-label',`${isDefault?'当前默认配置':'设为默认'} ${profile._configName}`);defaultControl.setAttribute('aria-pressed',String(isDefault));
  const defaultLabel=document.createElement('span');defaultLabel.textContent='设为默认';
  const defaultMark=document.createElement('span');defaultMark.className='profile-default-mark';defaultMark.textContent=isDefault?'✓':'';
  defaultControl.append(defaultLabel,defaultMark);defaultControl.addEventListener('click',()=>profileAction('default',profile));
  card.append(utilities,defaultControl);card.addEventListener('click',e=>{if(!e.target.closest('button'))openProfile(profile._configName);});$('profile-grid').append(card);
 }
 if(!provider?.profiles?.length){const empty=document.createElement('p');empty.className='empty';empty.textContent='还没有保存的配置，点击下方按钮新建。';$('profile-grid').append(empty);}
 updateApiAddress();
 loadProviderSettings();
}
async function profileAction(action,profile){
 if(busy)return;
 if(action==='delete'&&!confirm(`删除配置「${profile._configName}」？删除后，该配置的专属上传链接将不可用。`))return;
 const restoreFocus=action==='favorite'&&document.activeElement?.matches('.profile-utility.favorite');
 setBusy(true);const providerId=selected;document.querySelectorAll('.profile-utility,.profile-default').forEach(b=>b.disabled=true);
 try{
  if(action==='favorite'){
   const favorite=(Array.isArray(state.favorites)?state.favorites:[]).some(item=>item.providerId===providerId&&item.profileId===profile._id);
   const result=await api('/api/favorites',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({providerId,profileId:profile._id,favorite:!favorite,revision:state.revision})});savedResult(result);
   await loadState(providerId);toast(favorite?'已取消收藏':'已收藏，上传页可直接切换');
  }else{
   const result=await api('/api/profile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:providerId,profileId:profile._id,action,revision:state.revision})});savedResult(result);
   await loadState(providerId);toast({copy:'已创建独立配置副本',delete:'配置已删除',default:'已设为默认上传配置'}[action]);
  }
 }catch(error){toast(error.message,true);}
 finally{
  setBusy(false);showProfiles();
  if(restoreFocus&&activeView==='settings'&&selected===providerId&&!$('workspace').hidden)[...$('profile-grid').children].find(card=>card.dataset.profileId===profile._id)?.querySelector('.profile-utility.favorite')?.focus({preventScroll:true});
 }
}
async function openProfile(name=''){
 if(!confirmLeave())return;
 providerDirty=false;draftForms.delete('provider');draftForms.delete('profile');
 const provider=state.providers.find(p=>p.id===selected);editingProfile=name?provider?.profiles?.find(p=>p._configName===name):null;
 if(provider?.available===false){toast('此图床依赖的插件不可用，请先在插件管理中修复',true);return;}
 profileRevision=state.revision;
 $('profile').value=name;$('profile-name').value=name;$('make-default').checked=false;
 $('profile-list').hidden=true;$('provider-form').hidden=false;renderFields();updateApiAddress();
 const sequence=++editorSequence;const providerId=selected,profileId=editingProfile?._id;
 const save=$('provider-form').querySelector('button[type="submit"]');save.disabled=true;
 $('profile-settings').textContent='正在加载处理设置…';processingEditor=null;
 try{
  const query=new URLSearchParams({scope:profileId?'profile':'global',providerId,...(profileId?{profileId}:{})});
  const data=await api(`/api/settings?${query}`);if(sequence!==editorSequence||selected!==providerId)return;
  let fields=data.fields;
  if(!profileId){
   const parent=await api(`/api/settings?${new URLSearchParams({scope:'provider',providerId})}`);
   if(sequence!==editorSequence||selected!==providerId)return;
   const overrides=new Map(parent.fields.map(field=>[field.key,field.effective]));
   fields=data.fields.filter(field=>field.scopes?.includes('profile')||field.key?.startsWith('buildIn.')).map(field=>({...field,value:null,inherited:true,...(overrides.has(field.key)?{effective:overrides.get(field.key)}:{})}));
  }
  processingRevision=data.revision;processingEditor=window.PicListForms.render($('profile-settings'),fields,{scope:'profile',onChange:()=>{providerDirty=true;}});
  save.disabled=false;
 }catch(error){if(sequence===editorSequence){$('profile-settings').textContent=error.message;toast(error.message,true);}}
}
$('new-profile').addEventListener('click',()=>openProfile());
$('back-profiles').addEventListener('click',()=>{if(confirmLeave()){clearDrafts();showProfiles();}});
function renderFields(){
 selected=$('provider').value;const provider=state.providers.find(p=>p.id===selected);if(!provider)return;
 $('provider-title').textContent=`${provider.name} · ${editingProfile?editingProfile._configName:'新建配置'}`;
 const fields=provider.fields.map(field=>({...field,value:editingProfile?.[field.name]??field.default}));
 providerEditor=window.PicListForms.render($('provider-fields'),fields,{onChange:()=>{providerDirty=true;previewProvider();}});
 if(selected==='advancedplist')loadScriptChoices();
}
let previewTimer;
function previewProvider(){
 clearTimeout(previewTimer);const sequence=editorSequence,providerId=selected;
 previewTimer=setTimeout(async()=>{try{
  const values=providerEditor.allValues();const data=await api('/api/forms/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:'uploader',id:providerId,values})});
  if(sequence!==editorSequence||selected!==providerId||$('provider-form').hidden)return;
  const latest=providerEditor.allValues();
  if(JSON.stringify(latest)!==JSON.stringify(values))return;
  providerEditor.update(data.fields.map(field=>({...field,value:Object.hasOwn(values,field.name)?values[field.name]:field.value})));
  if(selected==='advancedplist')loadScriptChoices();
 }catch(error){if(sequence===editorSequence)toast(error.message,true);}},450);
}
async function loadScriptChoices(){
 const sequence=editorSequence;try{
  const data=await api('/api/scripts');if(sequence!==editorSequence||selected!=='advancedplist')return;
  const input=$('provider-fields').querySelector('[data-field="uploadScriptName"],[name="uploadScriptName"]');if(!input)return;
  const values=providerEditor.allValues(), provider=state.providers.find(item=>item.id===selected);
  const choices=[{name:'不使用脚本',value:''},...data.items.filter(item=>item.stage==='advancedplist').map(item=>({name:item.name,value:item.name.replace(/\.js$/,'')}))];
  providerEditor.update(provider.fields.map(field=>({...field,value:values[field.name],...(field.name==='uploadScriptName'?{type:'select',choices}:{} )})));
 }catch(error){if(sequence===editorSequence)toast(error.message,true);}
}
async function enter(epoch=sessionEpoch){await loadState();if(epoch!==sessionEpoch)return;$('login').hidden=true;$('workspace').hidden=false;view('upload');try{const result=await api('/heartbeat');if(epoch===sessionEpoch)$('service-status').textContent=result.success?'服务已连接':'服务启动中';}catch{if(epoch===sessionEpoch)$('service-status').textContent='服务启动中';}}
$('login-form').addEventListener('submit',async e=>{e.preventDefault();const button=e.submitter;const epoch=++sessionEpoch;button.disabled=true;$('login-error').textContent='';try{await api('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:$('key').value.trim()})});if(epoch!==sessionEpoch)return;$('key').value='';await enter(epoch);}catch(error){if(epoch===sessionEpoch&&error.name!=='AbortError')$('login-error').textContent=error.message;}finally{if(epoch===sessionEpoch)button.disabled=false;}});
$('logout').addEventListener('click',async()=>{if(!confirmLeave())return;const epoch=sessionEpoch;try{await api('/api/logout',{method:'POST'});if(epoch!==sessionEpoch)return;clearDrafts();showLogin();}catch(error){if(epoch===sessionEpoch&&error.name!=='AbortError')toast(error.message,true);}});
document.querySelectorAll('[data-view]').forEach(button=>button.addEventListener('click',()=>view(button.dataset.view)));
$('open-settings').addEventListener('click',()=>view('settings'));
$('switch-provider').addEventListener('click',()=>editCurrentProfile());
$('provider').addEventListener('change',()=>{if(!confirmLeave()){$('provider').value=selected;return;}clearDrafts();selected=$('provider').value;showProfiles();});
$('favorite-profiles').addEventListener('wheel',event=>{
 if(event.ctrlKey||event.metaKey||event.shiftKey||Math.abs(event.deltaX)>Math.abs(event.deltaY))return;
 const rail=event.currentTarget,max=rail.scrollWidth-rail.clientWidth;
 if(max<=0)return;
 const unit=event.deltaMode===1?16:event.deltaMode===2?rail.clientHeight:1;
 const delta=event.deltaY*unit;if(!delta)return;
 const before=rail.scrollLeft;rail.scrollLeft=Math.max(0,Math.min(max,before+delta));
 if(rail.scrollLeft!==before)event.preventDefault();
},{passive:false});
$('favorite-profiles').addEventListener('keydown',event=>{
 if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
 const rail=event.currentTarget,max=rail.scrollWidth-rail.clientWidth;if(max<=0)return;
 event.preventDefault();
 rail.scrollLeft=event.key==='Home'?0:event.key==='End'?max:Math.max(0,Math.min(max,rail.scrollLeft+(event.key==='ArrowLeft'?-96:96)));
});
async function editCurrentProfile(){
 if(busy)return;
 const provider=state.providers.find(item=>item.id===state.current);
 const profile=provider?.profiles?.find(item=>item._id===provider.defaultProfileId);
 if(!provider||!profile){view('settings');return;}
 if(activeView!=='settings')view('settings');
 if(activeView!=='settings')return;
 selected=provider.id;$('provider').value=selected;showProfiles();
 await openProfile(profile._configName);
}
$('provider-form').addEventListener('submit',async e=>{e.preventDefault();if(busy||!providerEditor||!processingEditor)return;setBusy(true);const button=e.submitter;button.disabled=true;const name=$('profile-name').value,providerId=selected;try{
 const result=await api('/api/provider',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:providerId,profileId:editingProfile?._id,values:providerEditor.values(),name,makeDefault:$('make-default').checked,processing:processingEditor.changes(),revision:profileRevision})});
 savedResult(result);providerDirty=false;await loadState(providerId,name.trim());toast(result.warning||'命名配置与处理设置已保存',result.serviceReady===false);
 }catch(error){toast(error.message,true);}finally{setBusy(false);button.disabled=!processingEditor;}});
async function copy(text){try{if(navigator.clipboard&&window.isSecureContext)await navigator.clipboard.writeText(text);else{const input=document.createElement('textarea');input.value=text;input.style.position='fixed';input.style.opacity='0';document.body.append(input);input.select();const ok=document.execCommand('copy');input.remove();if(!ok)throw new Error();}toast('链接已复制');}catch{toast('复制失败，请手动选择链接复制',true);}}
function row(name,detail){const row=document.createElement('div');row.className='file-row';const icon=document.createElement('span');icon.className='file-icon';icon.textContent=(name.split('.').pop()||'FILE').slice(0,5).toUpperCase();const info=document.createElement('div');info.className='file-info';const title=document.createElement('strong');title.textContent=name;const sub=document.createElement('small');sub.textContent=detail;info.append(title,sub);row.append(icon,info);return{row,info,sub};}
let uploadChain=Promise.resolve(),count=0;
function enqueue(files){if(!files.length)return;if(!state.current){toast('请先配置并保存一个图床',true);view('settings');return;}if(count===0)$('queue').replaceChildren();for(const file of files){count++;const item=row(file.name,`${(file.size/1024).toFixed(1)} KB`);const status=document.createElement('span');status.className='file-state';status.textContent='等待上传';item.row.append(status);$('queue').append(item.row);uploadChain=uploadChain.then(async()=>{try{if(file.size>100*1024*1024)throw new Error('文件超过 100 MB');status.textContent='上传中…';const form=new FormData();form.append('file',file,file.name);const result=await api('/upload',{method:'POST',body:form});if(!result.success||!result.result?.length)throw new Error(result.message||'上传失败，请检查图床配置');status.textContent='已完成';if(state.preferences?.autoCopy)copy(formatLinks(result.result));item.sub.textContent=result.result.join(' · ');const button=document.createElement('button');button.className='text-button';button.textContent='复制链接';button.addEventListener('click',()=>copy(formatLinks(result.result)));item.row.append(button);}catch(error){status.textContent='上传失败';status.classList.add('error');item.sub.textContent=error.message;}});}$('queue-count').textContent=count;}
$('files').addEventListener('change',e=>{enqueue([...e.target.files]);e.target.value='';});
for(const type of ['dragenter','dragover'])$('dropzone').addEventListener(type,e=>{e.preventDefault();$('dropzone').classList.add('dragover');});
for(const type of ['dragleave','drop'])$('dropzone').addEventListener(type,e=>{e.preventDefault();$('dropzone').classList.remove('dragover');});
$('dropzone').addEventListener('drop',e=>enqueue([...e.dataTransfer.files]));
$('clear-queue').addEventListener('click',async()=>{await uploadChain;count=0;$('queue-count').textContent='0';$('queue').replaceChildren();const empty=document.createElement('div');empty.className='empty';empty.textContent='准备好了，等待你的下一份文件。';$('queue').append(empty);});
$('mobile-logout').addEventListener('click',()=>$('logout').click());
$('dropzone').addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();$('files').click();}});

function fillProfiles(){const p=state.providers.find(p=>p.id===$('provider').value);$('profile').replaceChildren(new Option('新建配置',''));for(const profile of p?.profiles||[])$('profile').append(new Option(profile._configName,profile._configName));$('profile').value=p?.profiles?.[0]?._configName||'';$('profile-name').value=$('profile').value;updateApiAddress();}
function updateApiAddress(){const q=new URLSearchParams({key:'你的APIKey',picbed:$('provider').value});if($('profile-name').value.trim())q.set('configName',$('profile-name').value.trim());$('api-address').textContent=`${location.origin}/upload?${q}`;const id=$('provider').value;const docs={github:'github',aws:'s3',local:'files#local',sftpplist:'files#sftp',webdavplist:'files#webdav',alistplist:'services#alist',aliyun:'services#aliyun',tcyun:'services#tcyun',qiniu:'services#qiniu',upyun:'services#upyun',imgur:'services#imgur',lskyplist:'services#lsky',piclist:'services#piclist-server',advancedplist:'services#advanced',smms:'services#smms'};$('provider-doc').href=`https://piclist.cn/providers/${docs[id]||''}`;$('profiles-doc').href=$('provider-doc').href;}
$('profile').addEventListener('change',()=>{openProfile($('profile').value);});$('profile-name').addEventListener('input',updateApiAddress);$('copy-api').addEventListener('click',()=>copy($('api-address').textContent));
function formatLinks(urls, image=true, fileName){
 const format=state?.preferences?.outputFormat;
 const escapeHtml=value=>value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;');
 return urls.map(url=>{
  const name=fileName||url.split('/').pop()?.split('?')[0]||'image';
  if(format==='markdown')return `${image?'!':''}[${name.replace(/[\\[\]]/g,'\\$&')}](${url})`;
  if(format==='HTML')return image?`<img src="${escapeHtml(url)}" alt="image">`:`<a href="${escapeHtml(url)}">${escapeHtml(name)}</a>`;
  return url;
 }).join('\n');
}
async function loadGlobalSettings(){
 const sequence=++settingsSequence;
 try{const data=await api('/api/settings?scope=global');if(sequence!==settingsSequence||activeView!=='preferences')return;globalRevision=data.revision;
  let fields=data.fields;
  const previewTimers=new Map(),previewRequests=new Map();
  globalEditor=window.PicListForms.render($('global-settings'),fields,{scope:'global',onChange:change=>{
   draftForms.add('global');
   if(change.field==='picBed.secondUploader'){
    const provider=state.providers.find(item=>item.id===change.value);
    const profileId=provider?.defaultProfileId||provider?.profiles?.[0]?._id||'';
    fields=fields.map(field=>field.key==='picBed.secondUploaderConfig'?{...field,choices:(provider?.profiles||[]).map(profile=>({name:profile._configName,value:profile._id})),value:profileId}:field);
    globalEditor.update(fields);
    globalEditor.setValue('picBed.secondUploaderConfig',profileId);
   }
   if(change.field.startsWith('transformer.')&&change.childField){
    const key=change.field,request=(previewRequests.get(key)||0)+1,editor=globalEditor;
    previewRequests.set(key,request);clearTimeout(previewTimers.get(key));
    if(!change.valid)return;
    previewTimers.set(key,setTimeout(async()=>{try{
     const result=await api('/api/forms/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:'transformer',id:key.slice('transformer.'.length),values:change.answers})});
     if(sequence!==settingsSequence||activeView!=='preferences'||editor!==globalEditor||previewRequests.get(key)!==request||busy)return;
     fields=fields.map(field=>field.key===key?{...field,fields:result.fields}:field);editor.update(fields);
    }catch(error){if(sequence===settingsSequence&&previewRequests.get(key)===request&&activeView==='preferences')toast(error.message,true);}},450));
   }
  }});
 }catch(error){if(sequence===settingsSequence)toast(error.message,true);}
}
async function loadProviderSettings(){
 const providerId=selected,sequence=editorSequence;providerSettingsEditor=null;$('provider-settings').textContent='正在加载…';
 try{const data=await api(`/api/settings?${new URLSearchParams({scope:'provider',providerId})}`);if(sequence!==editorSequence||selected!==providerId)return;
  providerSettingsRevision=data.revision;providerSettingsEditor=window.PicListForms.render($('provider-settings'),data.fields,{scope:'provider',onChange:()=>draftForms.add('provider')});
 }catch(error){if(sequence===editorSequence)$('provider-settings').textContent=error.message;}
}
$('provider-settings-form').addEventListener('submit',async event=>{
 event.preventDefault();if(!providerSettingsEditor||busy)return;setBusy(true);event.submitter.disabled=true;
 try{const result=await api('/api/settings',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({scope:'provider',providerId:selected,changes:providerSettingsEditor.changes(),revision:providerSettingsRevision})});savedResult(result);draftForms.delete('provider');await loadState(selected);toast(result.warning||'图床专用设置已保存',result.serviceReady===false);}
 catch(error){toast(error.message,true);}finally{setBusy(false);event.submitter.disabled=false;}
});
$('preferences-form').addEventListener('submit',async event=>{
 event.preventDefault();if(!globalEditor||busy)return;setBusy(true);event.submitter.disabled=true;
 try{const result=await api('/api/settings',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({scope:'global',changes:globalEditor.changes(),revision:globalRevision})});savedResult(result);draftForms.delete('global');await loadState(selected);await loadGlobalSettings();if(!configDirty)await loadConfig();toast(result.warning||'通用设置已保存',result.serviceReady===false);}
 catch(error){toast(error.message,true);}finally{setBusy(false);event.submitter.disabled=false;}
});
let configRevision;
async function loadConfig(){if(configDirty)return;const sequence=++configSequence;try{const data=await api('/api/config');if(sequence!==configSequence||configDirty)return;$('config-json').value=data.text;configRevision=data.revision;$('config-result').textContent='已加载服务器配置';}catch(e){toast(e.message,true);}}
$('reload-config').addEventListener('click',()=>{if(busy)return;if(configDirty&&!confirm('放弃 JSON 草稿并重新加载服务器配置？'))return;configDirty=false;loadConfig();});
$('format-config').addEventListener('click',()=>{try{$('config-json').value=JSON.stringify(JSON.parse($('config-json').value),null,2);}catch{toast('JSON 格式不正确',true);}});
$('save-config').addEventListener('click',async()=>{if(busy)return;setBusy(true);const button=$('save-config');button.disabled=true;try{JSON.parse($('config-json').value);const data=await api('/api/config',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:$('config-json').value,revision:configRevision})});configRevision=data.revision;configDirty=false;savedResult(data);$('config-result').textContent=`已保存；原配置备份：${data.backup}`;await loadState();if(!draftForms.has('global'))await loadGlobalSettings();toast(data.warning||'配置已保存，上传服务已重新加载',data.serviceReady===false);}catch(e){toast(e.message,true);}finally{setBusy(false);button.disabled=false;}});

const initialEpoch=sessionEpoch;
enter(initialEpoch).catch(()=>{if(initialEpoch===sessionEpoch)showLogin();});
