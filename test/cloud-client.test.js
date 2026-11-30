import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccount } from '../web/cloud/client.js';
import { reportContext } from '../web/cloud/documents.js';
const pause=()=>new Promise(r=>setTimeout(r,20));
function mock(owner={id:'test-user',email:'a@example.org'}) {
  const map=new Map(),local={get:async k=>structuredClone(map.get(k)),has:async k=>map.has(k),put:async(k,v)=>map.set(k,structuredClone(v)),remove:async k=>map.delete(k),keys:async(prefix='')=>[...map.keys()].filter(k=>k.startsWith(prefix))};
  const calls=[],rows=[],remote=new Map();let profile=null,listener;
  let conflict=false,failSave=false;
  let verifiedUser=owner;
  const client={auth:{getSession:async()=>({data:{session:{user:owner}}}),getUser:async()=>({data:{user:verifiedUser}}),onAuthStateChange:fn=>{listener=fn;return {data:{subscription:{unsubscribe(){}}}};},
    signOut:async()=>{listener('SIGNED_OUT',null);return {data:{}}}},
    from(table){let eq={},value,deleted=false; const query={select(){return query},eq(k,v){eq[k]=v;return query},insert(v){value=v;return query},delete(){deleted=true;return query},
      single:async()=>({data:table==='projects'?remote.get(eq.id):value}),maybeSingle:async()=>({data:table==='profiles'?profile:rows.find(r=>r.hash===eq.hash)??null}),
      then(resolve){if(table==='datasets'&&value)rows.push(value);if(table==='projects'&&deleted)remote.delete(eq.id);return Promise.resolve({data:value}).then(resolve)}};return query;},
    storage:{from(){return {upload:async()=>({data:{}}),download:async()=>({data:new Blob(['{}'])})}}},
    async rpc(name,args){calls.push([name,structuredClone(args)]);
      if(name==='set_research_consent_v2'){profile={research_enabled:args.enabled,consent_revision:(profile?.consent_revision??0)+1,consent_version:'recommendation-research-v2'};return {data:profile};}
      if(name==='record_research_batch')return {data:{ok:true}};
      if(name==='save_project') {
        if(failSave)return {error:{code:'network'}};
        if(conflict){conflict=false;return {error:{code:'40001',message:'revision_conflict'}};}
        remote.set(args.project,{id:args.project,title:args.name,snapshot:args.document,revision:args.expected+1,thumbnail:args.thumbnail});
        return {data:args.expected+1};
      }return {data:args.events?.length??0};
    }};
  return {client,local,map,calls,remote,rows,listener:(...args)=>{verifiedUser=args[1]?.user;listener(...args)},setConflict:()=>conflict=true,setFail:v=>failSave=v};
}
const imported={rows:[{secret:123}],fieldTypes:{secret:'quantitative'}};
const project=n=>({format:'visualization-autocomplete',activeId:'a',savedAt:`${n}`,datasets:[{id:'a',name:'Private data',imported,session:{entries:[{calls:[n]}]}},{id:'unused',name:'Unopened example',imported:{rows:[]}}]});
function environment(){globalThis.window=new EventTarget();globalThis.document=new EventTarget();globalThis.location={origin:'http://localhost'};Object.defineProperty(globalThis.navigator,'onLine',{value:false,configurable:true});}
function online(value){Object.defineProperty(globalThis.navigator,'onLine',{value,configurable:true});}
const config={supabaseUrl:'https://example.supabase.co',supabaseKey:'test'};
test('Guest sessions retain consented history on the server without any workspace upload',async()=>{
 environment();const m=mock({id:'guest',is_anonymous:true}),a=await createAccount({...m,config});
 try{
  assert.equal(a.guest,true);
  await a.save(project(1));await a.newProject('Guest draft');online(true);await a.drain();
  assert.equal(m.map.size,0);assert.equal(m.calls.length,0);assert.equal(m.rows.length,0);
  await assert.rejects(a.list(),/Sign in/);await assert.rejects(a.datasets(),/Sign in/);
  await assert.rejects(a.open('private-project'),/Sign in/);await assert.rejects(a.remove('private-project'),/Sign in/);
  assert.throws(()=>a.duplicate('private-project'),/Sign in/);assert.throws(()=>a.rename('Private','private-project'),/Sign in/);
  a.record('apply',{method:'encodeColor'});await a.drain();assert.equal(m.calls.length,0);
  await a.consent(true);a.record('apply',{method:'encodeColor',field:'secret',args:imported});await a.drain();
  const sent=m.calls.filter(([n])=>n==='record_interactions');assert.equal(sent.length,1);
  assert.deepEqual(sent[0][1].events[0].payload,{type:'apply',method:'encodeColor'});
  await a.report({kind:'project',title:'Bug',description:'Repro',project:project(1),shareData:false});
  assert.equal(m.rows.length,0,'report without sharing data never uploads a dataset');
  await assert.rejects(a.report({kind:'project',project:project(1),shareData:true}),/Sign in/);
  await a.consent(false);a.record('apply',{method:'encodeSize'});await a.drain();
  assert.equal(m.calls.filter(([n])=>n==='record_interactions').length,1);
 }finally{a.destroy();}
});
test('Guest creation is explicit, persisted auth is reused, and sign-in enables private saving',async()=>{
 environment();const m=mock(null);let starts=0;
 m.client.auth.getSession=async()=>({data:{session:null}});
 m.client.auth.signInAnonymously=async()=>{starts++;const user={id:'guest',is_anonymous:true};m.listener('SIGNED_IN',{user});return {data:{user}};};
 const a=await createAccount({...m,config});
 try{
  assert.equal(starts,0);assert.equal(a.user,null);
  await a.tryWithoutAccount();await pause();assert.equal(a.guest,true);
  await a.tryWithoutAccount();assert.equal(starts,1);
  m.listener('SIGNED_IN',{user:{id:'registered',is_anonymous:false,email:'member@example.org'}});await pause();
  assert.equal(a.guest,false);await a.save(project(1));online(true);await a.drain();
  assert.equal(m.remote.size,1);assert.ok(m.rows[0].path.startsWith('registered/'));
 }finally{a.destroy();}
});
test('Durable jobs keep every committed revision, exclude unused examples, upload datasets once, isolate account switches',async()=>{
 environment();const m=mock();const identities=[];const a=await createAccount({...m,config,changed:s=>{if(s.identityChanged)identities.push(s.user?.id)}});
 try{
  await a.save(project(1));await a.save(project(2));await a.save({...project(2),savedAt:'later'});
  const jobs=[...m.map].filter(([k])=>k.startsWith('job:'));assert.equal(jobs.length,2);
  assert.equal(jobs[0][1].snapshot.datasets.length,1);assert.equal(jobs[0][1].snapshot.datasets[0].imported,undefined);
  assert.equal([...m.map.keys()].filter(k=>k.startsWith('data:')).length,1);
  online(true);await a.drain();assert.equal(m.calls.filter(([n])=>n==='save_project').length,2);assert.equal(m.rows.length,1);
  assert.equal([...m.map.keys()].filter(k=>k.startsWith('job:')).length,0);
  await a.rename('New name');await a.save(project(2));await a.drain();assert.equal(m.calls.filter(([n])=>n==='save_project').at(-1)[1].name,'New name');
  m.listener('SIGNED_IN',{user:{id:'second'}});await pause();await a.save(project(3));await a.drain();
  assert.ok(m.calls.filter(([n])=>n==='save_project').at(-1)[1].document.datasets[0].importRef.path.startsWith('second/'));
  assert.deepEqual(identities,['second']);
 }finally{a.destroy();}
});
test('No collection before choice, pending events purged on withdrawal, old epochs never replay',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  a.record('apply',{method:'encodeColor',field:'private'});await pause();assert.equal([...m.map.keys()].filter(k=>k.startsWith('event:')).length,0);
  await a.consent(true);a.record('apply',{method:'encodeColor',field:'private'});await pause();
  assert.equal([...m.map.keys()].filter(k=>k.startsWith('event:')).length,1);
  await a.consent(false);assert.equal([...m.map.keys()].filter(k=>k.startsWith('event:')).length,0);
  await a.consent(true);a.record('apply',{method:'encodeSize',args:imported});await pause();online(true);await a.drain();
  const events=m.calls.filter(([n])=>n==='record_interactions');assert.equal(events.length,1);assert.equal(events[0][1].consent,3);
  assert.deepEqual(events[0][1].events[0].payload,{type:'apply',method:'encodeSize'});
 }finally{a.destroy();}
});
test('inline renaming is durable offline, preserves project content, and never activates another project',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  await a.newProject('First');await a.save(project(1),'first-thumbnail');const first=a.current.id;
  online(true);await a.drain();const original=structuredClone(m.remote.get(first));
  await a.newProject('Second');await a.save(project(2),'second-thumbnail');await a.drain();const second=a.current.id;
  online(false);await a.rename('Renamed first',first);
  assert.equal(a.current.id,second);assert.equal(a.current.title,'Second');
  assert.equal((await m.local.get('active:test-user')).id,second);
  assert.equal((await m.local.get(`head:test-user:${first}`)).title,'Renamed first');
  online(true);await a.drain();
  assert.equal(m.remote.get(first).title,'Renamed first');
  assert.deepEqual(m.remote.get(first).snapshot,original.snapshot);assert.equal(m.remote.get(first).thumbnail,'first-thumbnail');
  // A project available only from the server can also be renamed unopened.
  await m.local.remove(`head:test-user:${first}`);await m.local.remove(`remote:test-user:${first}`);
  await a.rename('Remote project',first);await a.drain();assert.equal(m.remote.get(first).title,'Remote project');
  assert.equal(a.current.id,second);
  // A save queued immediately after rename must not restore its old name.
  const renamed=a.rename('Latest second'),saved=a.save(project(3),'new-thumbnail');
  await Promise.all([renamed,saved]);await a.drain();
  assert.equal(m.remote.get(second).title,'Latest second');
  assert.deepEqual(m.remote.get(second).snapshot.datasets[0].session.entries[0].calls,[3]);
  await assert.rejects(a.rename('   ',second),/Enter a project name/);
 }finally{a.destroy();}
});
test('Save conflicts stop until explicitly recovered and offline opening uses latest pending work',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  await a.save(project(1));const old=a.current.id;m.setConflict();online(true);await a.drain();
  assert.equal(a.current.id,old);assert.equal((await a.syncProblems())[0].phase,'conflict');
  await a.recoverConflict(old);await a.drain();assert.notEqual(a.current.id,old);assert.match(a.current.title,/recovered copy/);
  m.setFail(true);await a.save(project(2));await a.drain();
  const opened=await a.open(a.current.id);assert.deepEqual(opened.datasets[0].imported,imported);assert.deepEqual(opened.datasets[0].session.entries[0].calls,[2]);
 }finally{a.destroy();}
});
test('project previews check one pending key instead of cloning every offline revision',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  for(let i=0;i<80;i++)await a.save(project(i));
  const id=a.current.id,get=m.local.get,reads=[];
  m.local.get=async key=>{reads.push(key);return get(key);};
  const selected=await a.preview({id,revision:0});
  assert.deepEqual(selected.session.entries[0].calls,[79]);
  assert.equal(reads.filter(key=>key.startsWith('job:')).length,1,'only the pointed job is read, including its current project identity');
  assert.equal([...m.map.keys()].filter(key=>key.startsWith('job:')).length,80,'all authored revisions remain durable');
 }finally{a.destroy();}
});
test('a stale pending pointer still finds an unsynced revision from another tab',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  await a.save(project(1));online(true);await a.drain();const id=a.current.id;
  online(false);await a.save(project(2));
  const headKey=`head:test-user:${id}`,head=await m.local.get(headKey);
  await m.local.put(headKey,{...head,pendingJobKey:'job:test-user:already-drained'});
  online(true);m.setFail(true);
  assert.deepEqual((await a.preview({id,revision:1})).session.entries[0].calls,[2]);
  const duplicate=await a.duplicate(id);
  assert.deepEqual(duplicate.localSnapshot.datasets[0].session.entries[0].calls,[2]);
  assert.deepEqual((await a.open(id)).datasets[0].session.entries[0].calls,[2]);
 }finally{a.destroy();}
});
test('a pending job moved to a recovered copy cannot masquerade as the original project',async()=>{
 for(const operation of ['preview','duplicate','open']){
  environment();const m=mock(),a=await createAccount({...m,config});
  try{
   await a.save(project(1));online(true);await a.drain();const id=a.current.id;
   online(false);await a.save(project(2));const headKey=`head:test-user:${id}`,get=m.local.get;let moved=false;
   m.local.get=async key=>{
    const value=await get(key);
    if(key===headKey&&!moved){
     moved=true;const job=m.map.get(value.pendingJobKey);
     m.map.set(value.pendingJobKey,{...job,id:'recovered-project'});
     m.map.set(headKey,{...value,pendingJobKey:null});
    }
    return value;
   };
   online(true);m.setFail(true);
   const result=operation==='preview'?await a.preview({id,revision:1}):await a[operation](id);
   const saved=operation==='preview'?result:operation==='duplicate'?result.localSnapshot.datasets[0]:result.datasets[0];
   assert.deepEqual(saved.session.entries[0].calls,[1],operation);
   assert.ok([...m.map].some(([key,job])=>key.startsWith('job:')&&job.id==='recovered-project'),'recovered work remains durable');
  }finally{a.destroy();}
 }
});
test('duplicate detection snapshots mutable callers and ignores save timestamps',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  const draft=project(1);await a.save(draft);draft.datasets[0].session.entries[0].calls.push(2);await a.save(draft);
  assert.equal([...m.map.keys()].filter(key=>key.startsWith('job:')).length,2);
  const calls=[...m.map].filter(([key])=>key.startsWith('job:')).map(([,job])=>job.snapshot.datasets[0].session.entries[0].calls);
  assert.deepEqual(calls,[[1],[1,2]]);
  await a.save({...draft,savedAt:'later'});assert.equal([...m.map.keys()].filter(key=>key.startsWith('job:')).length,2);
 }finally{a.destroy();}
});
test('duplicating selected projects preserves the active workspace, all history, and latest offline or remote edits',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  await a.newProject('Source');await a.save(project(1),'source-thumbnail');const source=a.current.id;
  online(true);await a.drain();
  await a.newProject('Working');await a.save(project(2),'working-thumbnail');await a.drain();
  const active=structuredClone(a.current),original=structuredClone(m.remote.get(source));
  // Another device updates the source after the local head was cached.
  const remote=m.remote.get(source);remote.snapshot.datasets[0].session.entries.push({calls:[99]});remote.title='Updated elsewhere';
  const copy=await a.duplicate(source);await a.drain();
  assert.notEqual(copy.id,source);assert.equal(copy.title,'Updated elsewhere (copy)');
  assert.deepEqual(m.remote.get(copy.id).snapshot,remote.snapshot);assert.equal(m.remote.get(copy.id).thumbnail,'source-thumbnail');
  assert.deepEqual(a.current,active);assert.deepEqual(await m.local.get('active:test-user'),active);
  assert.equal(m.remote.get(source).revision,original.revision);
  // Copy unsynced work, including its full history, without network access.
  online(false);await a.save(project(3),'pending-thumbnail');
  const offline=await a.duplicate(active.id);
  assert.deepEqual(offline.localSnapshot.datasets[0].session.entries[0].calls,[3]);
  assert.equal(offline.thumbnail,'pending-thumbnail');assert.equal(a.current.id,active.id);
  online(true);await a.drain();assert.deepEqual(m.remote.get(offline.id).snapshot,m.remote.get(active.id).snapshot);
  await assert.rejects(a.duplicate('missing'),/Project unavailable/);
 }finally{a.destroy();}
});
test('Report without dataset permission strips inline data and storage paths as well',()=>{
 const context=reportContext({datasets:[{importRef:{path:'private',hash:'abc'},metadata:{sourceTable:[['secret']]},session:{calls:[{method:'createData',args:{values:[{secret:1}]}}]}}]});
 assert.ok(!JSON.stringify(context).includes('private'));assert.ok(!JSON.stringify(context).includes('secret'));assert.ok(JSON.stringify(context).includes('createData'));
});
test('reporter self-identification is saved for every report kind without changing sharing or consent',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  for(const kind of ['general','feature','project'])for(const isAiAgent of [false,true]){
   const result=await a.report({kind,title:'Feedback',description:'Details',project:kind==='project'?project(1):null,shareData:false,isAiAgent});
   assert.equal(result.context.reporter.isAiAgent,isAiAgent);assert.equal(result.share_data,false);
   if(kind==='project'){
    assert.equal(result.context.format,'visualization-autocomplete');
    assert.ok(!JSON.stringify(result.context).includes('secret'));assert.ok(!JSON.stringify(result.context).includes('/datasets/'));
   }else assert.deepEqual(result.context,{reporter:{isAiAgent}});
  }
  const defaultReport=await a.report({kind:'general',title:'Feedback',description:'Details'});
  assert.equal(defaultReport.context.reporter.isAiAgent,false);
  assert.equal(a.profile,null);assert.equal(m.calls.length,0);
 }finally{a.destroy();}
});
test('thumbnail reads preserve the workspace and revisions, hydrate only the active dataset, and use pending offline work',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  await a.newProject('Previewed');await a.save(project(1),'small');online(true);await a.drain();
  const first=a.current.id,row=structuredClone(m.remote.get(first));
  await a.newProject('Active');await a.save(project(2),'active');await a.drain();
  const current=structuredClone(a.current),calls=m.calls.length;
  assert.deepEqual(await a.preview(row),project(1).datasets[0]);
  // A fresh device downloads the active dataset only; older datasets may have
  // unavailable objects and must not prevent this preview from being drawn.
  await m.local.remove(`remote:test-user:${first}`);await m.local.remove(`head:test-user:${first}`);
  for(const key of [...m.map.keys()].filter(k=>k.startsWith('data:')))await m.local.remove(key);
  row.snapshot.datasets.push({id:'other',importRef:{hash:'missing',path:'missing.json'}});m.remote.set(first,row);
  const downloads=[];m.client.storage.from=()=>({download:async path=>{
   downloads.push(path);assert.notEqual(path,'missing.json');return {data:new Blob([JSON.stringify(imported)])};
  }});
  assert.deepEqual(await a.preview(row),project(1).datasets[0]);assert.equal(downloads.length,1);
  assert.deepEqual(a.current,current);assert.deepEqual(await m.local.get('active:test-user'),current);
  assert.equal(m.calls.length,calls);assert.equal(m.remote.get(first).revision,row.revision);
  online(false);await a.save(project(3),'pending');const before=m.calls.length;
  assert.deepEqual((await a.preview({id:current.id,revision:current.revision})).session.entries[0].calls,[3]);
  assert.equal(m.calls.length,before);
 }finally{a.destroy();}
});
test('a thumbnail read cannot complete across an account change',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  await a.save(project(1));online(true);await a.drain();const row=m.remote.get(a.current.id);
  for(const key of [...m.map.keys()].filter(k=>k.startsWith('data:')))await m.local.remove(key);
  let release;m.client.storage.from=()=>({download:async()=>new Promise(resolve=>{release=()=>resolve({data:new Blob([JSON.stringify(imported)])})})});
  const reading=assert.rejects(a.preview(row),/Account changed/);await pause();
  m.listener('SIGNED_IN',{user:{id:'second'}});await pause();release();await reading;
  assert.equal(a.user.id,'second');assert.equal(a.current,undefined);
 }finally{a.destroy();}
});
test('A rejected persisted session cannot restore an account or private draft',async()=>{
 environment();const m=mock();m.client.auth.getUser=async()=>({data:{user:null},error:{status:401,message:'Invalid token'}});
 const a=await createAccount({...m,config});
 try { assert.equal(a.user,null);assert.equal(a.current,null);await a.save(project(1));assert.equal(m.map.size,0); }
 finally { a.destroy(); }
});
test('view preference writes bind to the original bearer token across an account switch',async()=>{
 environment();const m=mock();
 m.client.auth.getSession=async()=>({data:{session:{user:{id:'test-user'},access_token:'owner-a-token'}}});
 const a=await createAccount({...m,config}),previousFetch=globalThis.fetch;let finish,request;
 try{
  globalThis.fetch=async(url,options)=>{request={url,options};return new Promise(resolve=>{finish=()=>resolve({ok:true})})};
  const saving=a.saveViewPreferences({vis_view_mode:'transition'},'test-user');await pause();
  assert.equal(request.options.headers.Authorization,'Bearer owner-a-token');
  assert.deepEqual(JSON.parse(request.options.body),{data:{vis_view_mode:'transition'}});
  m.listener('SIGNED_IN',{user:{id:'second'}});await pause();finish();await saving;
  assert.equal(a.user.id,'second');assert.equal(a.user.user_metadata,undefined);
  await assert.rejects(a.saveViewPreferences({vis_view_mode:'preview'},'test-user'),/Account changed/);
 }finally{globalThis.fetch=previousFetch;a.destroy();}
});

test('asynchronous thumbnails preserve every authored revision and the final image',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  let finish;const image=new Promise(resolve=>{finish=resolve});
  const first=a.save(project(1),image),second=a.save(project(2),Promise.resolve(null)),third=a.save(project(3),Promise.resolve('last-image'));
  await Promise.all([first,second,third]);
  assert.equal([...m.map.keys()].filter(k=>k.startsWith('job:')).length,3,'all revisions are durable before the first PNG finishes');
  finish('first-image');await pause();
  const jobs=[...m.map].filter(([k])=>k.startsWith('job:')).map(([,job])=>job);
  assert.deepEqual(jobs.map(job=>job.snapshot.datasets[0].session.entries[0].calls),[[1],[2],[3]]);
  assert.deepEqual(jobs.map(job=>job.thumbnail),['first-image',null,'last-image']);
  online(true);await a.drain();assert.equal(m.remote.get(a.current.id).thumbnail,'last-image');
 }finally{a.destroy();}
});

test('restarting before a PNG completes still syncs the durable authored revision',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 await a.save(project(7),new Promise(()=>{}));const id=a.current.id;a.destroy();
 online(true);const restored=await createAccount({...m,config});
 try {await restored.drain();assert.deepEqual(m.remote.get(id).snapshot.datasets[0].session.entries[0].calls,[7]);}
 finally {restored.destroy();}
});

test('deleting a project fences late thumbnails and autosaves until remote and local removal finish',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 let releaseDelete,finishImage;
 const deletionEntered=Promise.withResolvers();
 try{
  await a.save(project(1));online(true);await a.drain();const id=a.current.id;
  await a.save(project(2),new Promise(resolve=>{finishImage=resolve}));
  const from=m.client.from;
  m.client.from=table=>{
   const query=from(table);
   if(table==='projects')query.delete=()=>({eq:async(_,deleted)=>{
    m.remote.delete(deleted);deletionEntered.resolve();
    await new Promise(resolve=>{releaseDelete=resolve});return {data:null};
   }});
   return query;
  };
  const removing=a.remove(id);await deletionEntered.promise;
  const lateSave=a.save(project(3));finishImage('late image');
  // Flush the derived-image microtasks while DELETE's response is held. A
  // thumbnail must not restart authoring sync across the deletion boundary.
  await new Promise(setImmediate);await a.drain();
  assert.equal(m.calls.filter(([name])=>name==='save_project').length,1);
  releaseDelete();await removing;await lateSave;await a.drain();
  assert.equal(m.remote.has(id),false);
  assert.equal([...m.map].some(([key,value])=>key.startsWith('job:')&&value.id===id),false);
  assert.equal(await m.local.get(`head:test-user:${id}`),undefined);
  assert.equal(await m.local.get(`remote:test-user:${id}`),undefined);
  assert.notEqual(a.current.id,id);
 }finally{releaseDelete?.();finishImage?.(null);a.destroy();}
});

test('failed deletion preserves pending edits and resumes synchronization without changing the active project',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 let releaseDelete;const deletionEntered=Promise.withResolvers();
 try{
  await a.save(project(1));online(true);await a.drain();const id=a.current.id;
  const from=m.client.from;
  m.client.from=table=>{
   const query=from(table);
   if(table==='projects')query.delete=()=>({eq:async()=>{
    deletionEntered.resolve();await new Promise(resolve=>{releaseDelete=resolve});return {error:new Error('Delete failed')};
   }});
   return query;
  };
  const removing=assert.rejects(a.remove(id),/Delete failed/);await deletionEntered.promise;
  const saved=a.save(project(2));releaseDelete();await removing;await saved;await a.drain();
  assert.equal(a.current.id,id);
  assert.deepEqual(m.remote.get(id).snapshot.datasets[0].session.entries[0].calls,[2]);
  m.client.from=table=>{
   const query=from(table);
   if(table==='projects')query.delete=()=>({eq:async()=>({error:new Error('Delete failed again')})});
   return query;
  };
  await assert.rejects(a.remove(id),/Delete failed again/);
  await a.newProject('Next visualization');
  assert.equal(a.current.title,'Next visualization','a failed delete must not poison later workspace operations');
 }finally{releaseDelete?.();a.destroy();}
});

test('deletion waits for an in-flight revision before issuing DELETE',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 const savingEntered=Promise.withResolvers(),releaseSave=Promise.withResolvers(),order=[];
 try{
  await a.save(project(1));online(true);await a.drain();const id=a.current.id;
  const rpc=m.client.rpc,from=m.client.from;
  m.client.rpc=async(name,args)=>{
   if(name==='save_project'){savingEntered.resolve();await releaseSave.promise;order.push('save');}
   return rpc(name,args);
  };
  m.client.from=table=>{
   const query=from(table);
   if(table==='projects')query.delete=()=>({eq:async(_,deleted)=>{order.push('delete');m.remote.delete(deleted);return {data:null};}});
   return query;
  };
  await a.save(project(2));await savingEntered.promise;
  const removing=a.remove(id),lateSave=a.save(project(3));
  await new Promise(setImmediate);assert.deepEqual(order,[]);
  releaseSave.resolve();await removing;await lateSave;await a.drain();
  assert.deepEqual(order,['save','delete']);assert.equal(m.remote.has(id),false);
 }finally{releaseSave.resolve();a.destroy();}
});

test('An offline withdrawal stays disabled after reload until the server acknowledges it',async()=>{
 environment();const m=mock(),a=await createAccount({...m,config});
 try{
  await a.consent(true);const rpc=m.client.rpc;
  m.client.rpc=async(name,args)=>name==='set_research_consent_v2'?{error:new Error('offline')}:rpc(name,args);
  await assert.rejects(a.consent(false),/offline/);assert.equal(a.research.enabled,false);
  assert.equal(await m.local.get('research-optout:test-user'),'consent');
  const b=await createAccount({...m,config});try{assert.equal(b.profile.research_enabled,false);assert.equal(b.research.enabled,false);
   m.client.rpc=rpc;online(true);await b.drain();await pause();assert.equal(await m.local.get('research-optout:test-user'),undefined);
  }finally{b.destroy();}
 }finally{a.destroy();}
});
test('Unavailable research preference storage stops logging without preventing sign-in',async()=>{
 environment();const m=mock();await m.client.rpc('set_research_consent_v2',{enabled:true});
 const get=m.local.get;m.local.get=key=>key.startsWith('research-optout:')?Promise.reject(Error('unavailable')):get(key);
 const account=await createAccount({...m,config});try{assert.equal(account.user.id,'test-user');assert.equal(account.loaded,true);assert.equal(account.research.enabled,false);}
 finally{account.destroy();}
});

const saves = m => m.calls.filter(([name]) => name === 'save_project').map(([, args]) => args);
const atomicLocal = m => { m.local.update = async (key, transform) => {
 const value = transform(structuredClone(m.map.get(key))); if (value !== undefined) m.map.set(key, structuredClone(value)); return structuredClone(value);
}; return m; };
const strictSaves = m => {
 const original = m.client.rpc.bind(m.client), receipts = new Map();
 m.client.rpc = async (name, args) => {
  if(name !== 'save_project')return original(name,args);
  m.calls.push([name,structuredClone(args)]);
  if(receipts.has(args.operation))return {data:receipts.get(args.operation)};
  const row=m.remote.get(args.project);
  if((row?.revision??0)!==args.expected)return {error:{code:'PT409',message:'revision_conflict'},status:409};
  const revision=args.expected+1;receipts.set(args.operation,revision);
  m.remote.set(args.project,{id:args.project,title:args.name,revision,snapshot:structuredClone(args.document),thumbnail:args.thumbnail});
  return {data:revision};
 };
 return receipts;
};

test('reload uses the acknowledged revision for rename and continues outstanding queue lineage',async()=>{
 environment();const m=atomicLocal(mock());strictSaves(m);let a=await createAccount({...m,config});
 try{
  await a.save(project(1));online(true);await a.drain();const id=a.current.id;
  a.destroy();a=await createAccount({...m,config});
  await a.rename('Renamed after reload');await a.drain();
  assert.equal(m.remote.get(id).revision,2);assert.equal(m.remote.get(id).title,'Renamed after reload');
  online(false);await a.save(project(2));await a.save(project(3));
  a.destroy();a=await createAccount({...m,config});await a.save(project(4));
  online(true);await a.drain();
  assert.equal(m.remote.get(id).revision,5);assert.deepEqual(saves(m).map(r=>r.expected),[0,1,2,3,4]);
  assert.equal((await a.syncProblems()).length,0);
 }finally{a.destroy();}
});

test('browser locks hand off immediately and ignore stale fallback leases left by an old tab',async()=>{
 environment();const m=atomicLocal(mock());strictSaves(m);const descriptor=Object.getOwnPropertyDescriptor(navigator,'locks');
 let entered,release;const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r);let lockCalls=0;
 Object.defineProperty(navigator,'locks',{configurable:true,value:{async request(name,run){
  assert.equal(name,'vis-project-save:test-user');assert.equal(typeof run,'function','Wait for handoff instead of ifAvailable polling');
  lockCalls++;entered();await gate;return run();
 }}});
 const a=await createAccount({...m,config});
 try{
  await m.local.put('save-lock:test-user',{token:'closed-tab',expires:Date.now()+120000});
  await a.save(project(1));online(true);const syncing=a.drain();await started;
  assert.equal(saves(m).length,0);await a.save(project(2));release();await syncing;
  assert.equal(m.remote.get(a.current.id).revision,2);assert.equal((await a.syncProblems()).length,0);
  assert.ok(lockCalls>=1);
 }finally{release();a.destroy();if(descriptor)Object.defineProperty(navigator,'locks',descriptor);else delete navigator.locks;}
});

test('persistent revision conflicts stop after one RPC despite new edits, timer ticks, and reload',async()=>{
 for(const code of ['40001','PT409']){
  environment();const m=atomicLocal(mock());let time=0;
  m.client.rpc=async(name,args)=>{m.calls.push([name,structuredClone(args)]);if(saves(m).length>12)throw new Error('Baseline safety cutoff');return {error:{code,message:'revision_conflict'},status:code==='PT409'?409:500};};
  let a=await createAccount({...m,config,now:()=>time});
  try{
   await a.save(project(1));const id=a.current.id;online(true);await a.drain();
   for(let n=2;n<25;n++){time+=60000;await a.save(project(n));await a.drain();}
   assert.equal(saves(m).length,1);assert.equal(a.current.id,id);
   assert.equal([...m.map.keys()].filter(k=>k.startsWith('job:')).length,24);
   a.destroy();a=await createAccount({...m,config,now:()=>time});
   for(let n=0;n<20;n++){time+=60000;await a.drain();}
   assert.equal(saves(m).length,1);assert.equal((await a.syncProblems())[0].phase,'conflict');
   assert.deepEqual((await a.open(id)).datasets[0].session.entries[0].calls,[24]);
  }finally{a.destroy();}
 }
});

test('504 retries have a durable five-attempt budget, jitter, and an identical operation and payload',async()=>{
 environment();const m=atomicLocal(mock());let time=1000;
 m.client.rpc=async(name,args)=>{m.calls.push([name,structuredClone(args)]);return {error:{code:'PGRST003',message:'pool timeout'},status:504};};
 let a=await createAccount({...m,config,now:()=>time,random:()=>0.5});
 try{
  await a.save(project(1),'first');online(true);await a.drain();const first=saves(m)[0];
  for(let n=0;n<30;n++)await a.drain();assert.equal(saves(m).length,1);
  const firstState=(await a.syncProblems())[0];assert.equal(firstState.nextAttemptAt,6000);
  for(let n=2;n<=5;n++){time=(await a.syncProblems())[0].nextAttemptAt;await a.save(project(n),'new');await a.drain();}
  assert.equal(saves(m).length,5);saves(m).forEach(request=>assert.deepEqual(request,first));
  a.destroy();a=await createAccount({...m,config,now:()=>time});
  time+=86400000;await a.save(project(6));await a.drain();assert.equal(saves(m).length,5);
  assert.equal((await a.syncProblems())[0].phase,'paused');
  assert.equal([...m.map.keys()].filter(k=>k.startsWith('job:')).length,6);
 }finally{a.destroy();}
});

test('a committed timeout retries the original operation once without duplicate revisions or stale remote head',async()=>{
 environment();const m=atomicLocal(mock()),receipts=strictSaves(m);let time=0,first=true;
 const rpc=m.client.rpc;m.client.rpc=async(name,args)=>{const result=await rpc(name,args);if(name==='save_project'&&first){first=false;return {error:{code:'',message:'network failure'},status:0};}return result;};
 const a=await createAccount({...m,config,now:()=>time,random:()=>0.5});
 try{
  await a.save(project(1),'first');online(true);await a.drain();const id=a.current.id;
  await a.save(project(2),'second');time=5000;await a.drain();
  assert.equal(receipts.size,2);assert.equal(m.remote.get(id).revision,2);
  const requests=saves(m);assert.deepEqual(requests[1],requests[0]);assert.equal(requests[2].expected,1);
  assert.equal([...m.map.keys()].filter(k=>k.startsWith('job:')).length,0);
  assert.deepEqual(m.remote.get(id).snapshot.datasets[0].session.entries[0].calls,[2]);
 }finally{a.destroy();}
});

test('two browser clients serialize saves and never silently rebase stale edits onto another tab',async()=>{
 environment();const m=atomicLocal(mock());strictSaves(m);const a=await createAccount({...m,config});let b;
 try{
  await a.save(project(1));online(true);await a.drain();const id=a.current.id;
  b=await createAccount({...m,config});await b.open(id);online(false);
  await a.save(project(2));await b.save(project(3));online(true);
  await Promise.all([a.drain(),b.drain()]);await a.drain();
  assert.equal(m.remote.get(id).revision,2);assert.deepEqual(m.remote.get(id).snapshot.datasets[0].session.entries[0].calls,[2]);
  assert.equal(saves(m).at(-1).expected,1);assert.equal((await a.syncProblems())[0].phase,'conflict');
  assert.deepEqual((await b.open(id)).datasets[0].session.entries[0].calls,[3]);
  const copy=await b.recoverConflict(id);await b.drain();await a.drain();
  assert.deepEqual(m.remote.get(copy.id).snapshot.datasets[0].session.entries[0].calls,[3]);
  assert.deepEqual(m.remote.get(id).snapshot.datasets[0].session.entries[0].calls,[2]);
 }finally{a.destroy();b?.destroy();}
});

test('rapid edits during an in-flight save stay ordered with only one save in flight',async()=>{
 environment();const m=atomicLocal(mock());strictSaves(m);let release,entered;
 const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);let inFlight=0,max=0;
 const rpc=m.client.rpc;m.client.rpc=async(name,args)=>{
  if(name!=='save_project')return rpc(name,args);
  inFlight++;max=Math.max(max,inFlight);if(args.expected===0){entered();await gate;}
  try{return await rpc(name,args);}finally{inFlight--;}
 };
 const a=await createAccount({...m,config});
 try{
  await a.save(project(1));online(true);const draining=a.drain();await started;
  for(let n=2;n<=20;n++)await a.save(project(n));release();await draining;await a.drain();
  assert.equal(max,1);assert.equal(saves(m).length,20);assert.equal(m.remote.get(a.current.id).revision,20);
  assert.deepEqual(m.remote.get(a.current.id).snapshot.datasets[0].session.entries[0].calls,[20]);
 }finally{release();a.destroy();}
});

test('destroy and project switches abort in-flight saves, preserve their payload, and stop the obsolete loop',async()=>{
 for(const action of ['destroy','newProject']){
  environment();const m=atomicLocal(mock());let entered,aborted=false;const started=new Promise(r=>entered=r);
  m.client.rpc=(name,args)=>{
   if(name!=='save_project')return Promise.resolve({data:{}});
   m.calls.push([name,structuredClone(args)]);let signal;
   const call={retry(){return call},abortSignal(s){signal=s;return call},then(resolve){entered();return new Promise(r=>{
    const abort=()=>{aborted=true;r({error:{code:'',message:'aborted'},status:0});};
    if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});
   }).then(resolve);}};return call;
  };
  const a=await createAccount({...m,config});
  try{
   await a.save(project(1));await a.save(project(2));online(true);const draining=a.drain();await started;
   if(action==='destroy')a.destroy();else await a.newProject();await draining;
   assert.equal(aborted,true);assert.equal(saves(m).length,1);
   if(action==='destroy'){for(let n=0;n<10;n++)await a.drain();assert.equal(saves(m).length,1);}
   assert.equal([...m.map.keys()].filter(k=>k.startsWith('job:')).length,2);
  }finally{a.destroy();}
 }
});

test('conflict inspection retains the remote document and manual recovery preserves all pending history',async()=>{
 environment();const m=atomicLocal(mock());strictSaves(m);const a=await createAccount({...m,config});
 try{
  await a.save(project(1));online(true);await a.drain();const id=a.current.id;
  online(false);await a.save(project(2));await a.save(project(3));
  m.remote.get(id).revision=8;const remote=structuredClone(m.remote.get(id));
  online(true);await a.drain();const count=saves(m).length;
  for(let n=0;n<30;n++)await a.drain();assert.equal(saves(m).length,count);
  const problem=(await a.syncProblems())[0];assert.equal(problem.remote.revision,8);
  await assert.rejects(a.retrySave(id),/separate copy/);
  const copy=await a.recoverConflict(id);await a.drain();
  assert.deepEqual(m.remote.get(id),remote);assert.equal(m.remote.get(copy.id).revision,2);
  assert.deepEqual(saves(m).filter(r=>r.project===copy.id).map(r=>r.document.datasets[0].session.entries[0].calls),[[2],[3]]);
 }finally{a.destroy();}
});

test('legacy pending jobs are preserved for explicit recovery without guessing a revision',async()=>{
 environment();const m=atomicLocal(mock());strictSaves(m);const a=await createAccount({...m,config});
 try{
  await a.save(project(1));const id=a.current.id;
  for(const [key,job]of m.map)if(key.startsWith('job:')){delete job.expected;m.map.set(key,job);}
  online(true);for(let n=0;n<10;n++)await a.drain();assert.equal(saves(m).length,0);
  assert.equal((await a.syncProblems())[0].reason,'legacy-pending');
  const copy=await a.recoverConflict(id);await a.drain();
  assert.equal(m.remote.get(copy.id).revision,1);assert.equal(m.remote.has(id),false);
 }finally{a.destroy();}
});

test('edits queued while conflict recovery is running follow the recovered project',async()=>{
 environment();const m=atomicLocal(mock());strictSaves(m);const a=await createAccount({...m,config});
 let release,entered;const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);
 try{
  await a.save(project(1));online(true);await a.drain();const id=a.current.id;
  m.remote.get(id).revision=8;await a.save(project(2));await a.drain();
  const original=structuredClone(m.remote.get(id)),put=m.local.put;
  m.local.put=async(key,value)=>{if(key.startsWith('job:')&&value.id!==id){entered();await gate;}return put(key,value);};
  const recovering=a.recoverConflict(id);await started;
  const editing=a.save(project(3));release();const copy=await recovering;await editing;await a.drain();
  assert.deepEqual(m.remote.get(id),original);
  assert.equal(a.current.id,copy.id);assert.equal(m.remote.get(copy.id).revision,2);
  assert.deepEqual(saves(m).filter(r=>r.project===copy.id).map(r=>r.document.datasets[0].session.entries[0].calls),[[2],[3]]);
 }finally{release();a.destroy();}
});

test('a late thumbnail cannot change a request another tab already submitted',async()=>{
 environment();const m=atomicLocal(mock());strictSaves(m);let time=0,first=true,resolveImage;
 const image=new Promise(r=>resolveImage=r),rpc=m.client.rpc;
 m.client.rpc=async(name,args)=>{const result=await rpc(name,args);if(name==='save_project'&&first){first=false;return {error:{code:'PGRST003'},status:504};}return result;};
 const a=await createAccount({...m,config,now:()=>time,random:()=>0.5});let b;
 try{
  await a.save(project(1),image);b=await createAccount({...m,config,now:()=>time,random:()=>0.5});
  online(true);await b.drain();const request=saves(m)[0];assert.equal(request.thumbnail,null);
  resolveImage('late-image');await pause();time=5000;await b.drain();await a.drain();
  assert.equal(saves(m).length,2);assert.deepEqual(saves(m)[1],request);
  assert.equal(m.remote.get(request.project).revision,1);
 }finally{resolveImage(null);a.destroy();b?.destroy();}
});

test('failure to retrieve the remote document leaves conflict and local edits durable',async()=>{
 environment();const m=atomicLocal(mock());
 const from=m.client.from;m.client.from=table=>{const q=from(table);if(table==='projects')q.single=async()=>({error:{code:'PGRST003'}});return q;};
 m.client.rpc=async(name,args)=>{m.calls.push([name,structuredClone(args)]);return {error:{code:'PT409',message:'revision_conflict'},status:409};};
 const a=await createAccount({...m,config});
 try{
  await a.save(project(1));online(true);await a.drain();
  for(let n=0;n<20;n++)await a.drain();assert.equal(saves(m).length,1);
  const state=(await a.syncProblems())[0];assert.equal(state.phase,'conflict');assert.equal(state.remote,undefined);
  assert.deepEqual((await a.open(a.current.id)).datasets[0].session.entries[0].calls,[1]);
 }finally{a.destroy();}
});

test('permanent failures pause immediately; an explicit retry resumes the same durable operation',async()=>{
 environment();const m=atomicLocal(mock());let failed=true;
 const rpc=m.client.rpc;m.client.rpc=async(name,args)=>{
  if(name==='save_project'&&failed){m.calls.push([name,structuredClone(args)]);return {error:{code:'42501',message:'denied'},status:403};}
  return rpc(name,args);
 };
 const a=await createAccount({...m,config});
 try{
  await a.save(project(1));online(true);await a.drain();const request=saves(m)[0];
  for(let n=0;n<10;n++)await a.drain();assert.equal(saves(m).length,1);
  assert.equal((await a.syncProblems())[0].phase,'paused');
  failed=false;await a.retrySave(a.current.id);assert.deepEqual(saves(m)[1],request);assert.equal((await a.syncProblems()).length,0);
 }finally{a.destroy();}
});

test('a conflicting project cannot starve another project or consented research events',async()=>{
 environment();const m=atomicLocal(mock());const rpc=m.client.rpc;let blocked;
 m.client.rpc=async(name,args)=>{
  if(name==='save_project'&&args.project===blocked){m.calls.push([name,structuredClone(args)]);return {error:{code:'PT409',message:'revision_conflict'},status:409};}
  return rpc(name,args);
 };
 const a=await createAccount({...m,config});
 try{
  await a.save(project(1));blocked=a.current.id;await a.newProject('Independent');await a.save(project(2));const other=a.current.id;
  await a.consent(true);a.record('apply',{method:'encodeSize'});online(true);await a.drain();
  assert.equal(m.remote.get(other).revision,1);assert.equal(saves(m).filter(r=>r.project===blocked).length,1);
  assert.equal(m.calls.filter(([name])=>name==='record_interactions').length,1);
 }finally{a.destroy();}
});
