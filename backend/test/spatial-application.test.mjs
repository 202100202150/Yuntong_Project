import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createLocalSpatialRouter, defaultSpatialConfig, spatialConfigurationId } from '../src/product/spatial.mjs';
import { startBackend } from '../src/index.mjs';

const project=path.resolve(import.meta.dirname,'../../camera-rtsp-low-latency');
const work=path.resolve(import.meta.dirname,'../work');
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
async function fixture(t,request) {
 fs.mkdirSync(work,{recursive:true});
 const directory=fs.mkdtempSync(path.join(work,'spatial-application-'));
 const audits=[],store={directory,audit:(...args)=>audits.push(args)};
 let changes=0;
 const spatial=createLocalSpatialRouter(store,{project},{request},()=>{changes++;});
 const app=express();app.use(express.json());
 app.use((req,_res,next)=>{req.user={username:'calibration-test',permissions:['monitor','devices']};next();});
 app.use('/api',spatial.router);
 app.use((error,_req,res,_next)=>res.status(error.status||500).json({error:error.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));fs.rmSync(directory,{recursive:true,force:true});});
 const call=async(route,body)=>{
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api${route}`,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:response.status,value:await response.json()};
 };
 return {directory,store,spatial,call,audits,get changes(){return changes;}};
}

test('a saved import reports applied only after a matching active-runtime acknowledgement and reloads durably',{timeout:20000},async t=>{
 let mode='applied';const calls=[];
 const f=await fixture(t,async(url,args)=>{
  calls.push([url,args]);
  if(mode==='offline')throw Error('offline');
  return {data:{config:mode==='wrong'?defaultSpatialConfig():args.body.config}};
 });
 const raw=defaultSpatialConfig();raw.rig.baselineMeters=2;
 const saved=await f.call('/spatial/config',{config:raw});
 assert.equal(saved.status,200,JSON.stringify(saved.value));
 assert.equal(saved.value.applied,true);
 assert.equal(saved.value.configPath,path.join(f.directory,'spatial-config.json'));
 assert.equal(saved.value.configurationId,spatialConfigurationId(saved.value.config));
 assert.equal(calls[0][0],'/v1/spatial/config');assert.equal(calls[0][1].ensureStarted,true);
 assert.deepEqual(JSON.parse(fs.readFileSync(saved.value.configPath,'utf8')),saved.value.config);
 assert.deepEqual((await f.call('/spatial/config')).value.config,saved.value.config);
 const restored=createLocalSpatialRouter(f.store,{project},{request:async()=>{throw Error('offline');}});
 assert.deepEqual(restored.load(),saved.value.config);
 mode='wrong';raw.rig.baselineMeters=3;
 assert.equal((await f.call('/spatial/config',{config:raw})).value.applied,false);
 mode='offline';raw.rig.baselineMeters=4;
 const offline=await f.call('/spatial/config',{config:raw});
 assert.equal(offline.value.applied,false);assert.match(offline.value.message,/尚未确认应用/);
 assert.equal(restored.load().rig.baselineMeters,4);
 assert.equal(f.changes,3);
 raw.rig.baselineMeters=0;
 assert.equal((await f.call('/spatial/config',{config:raw})).status,400);
 assert.equal(restored.load().rig.baselineMeters,4);
 assert.equal(calls.length,3);
});

test('concurrent imports serialize disk persistence together with runtime application',{timeout:20000},async t=>{
 const firstStarted=deferred(),releaseFirst=deferred();const applied=[];
 const f=await fixture(t,async(_url,args)=>{
  const baseline=args.body.config.rig.baselineMeters;
  if(baseline===2){firstStarted.resolve();await releaseFirst.promise;}
  applied.push(baseline);return {data:{config:args.body.config}};
 });
 const first=defaultSpatialConfig(),second=defaultSpatialConfig();first.rig.baselineMeters=2;second.rig.baselineMeters=3;
 const savingFirst=f.call('/spatial/config',{config:first});
 await Promise.race([firstStarted.promise,savingFirst.then(result=>{throw Error('First application failed: '+JSON.stringify(result));})]);
 const savingSecond=f.call('/spatial/config',{config:second});
 await new Promise(resolve=>setTimeout(resolve,50));
 assert.equal(f.spatial.load().rig.baselineMeters,2);
 assert.deepEqual(applied,[]);
 releaseFirst.resolve();
 const results=await Promise.all([savingFirst,savingSecond]);
 assert.equal(results.every(result=>result.value.applied===true),true);
 assert.deepEqual(applied,[2,3]);assert.equal(f.spatial.load().rig.baselineMeters,3);
});

test('a status request started before an import cannot republish the previous calibration after save',{timeout:20000},async t=>{
 fs.mkdirSync(work,{recursive:true});const directory=fs.mkdtempSync(path.join(work,'spatial-status-'));
 const firstStatus=deferred(),releaseStatus=deferred();let count=0,current='before';
 const runtime=await startBackend({port:0,dataDirectory:directory,startBridge:false,bridge:{
  configure(){},async stop(){},request:async(url,args)=>{
   if(url==='/v1/status'){
    const message=current;
    if(count++===0){firstStatus.resolve();await releaseStatus.promise;}
    return {data:{spatial:{state:'no_targets',message}}};
   }
   if(url==='/v1/spatial/config'){current='after';return {data:{config:args.body.config}};}
   throw Error('unexpected route '+url);
  },
 }});
 t.after(async()=>{releaseStatus.resolve();await runtime.close();fs.rmSync(directory,{recursive:true,force:true});});
 const setup=await fetch(runtime.url+'/api/auth/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'spatialtest',password:'calibration-testing-password'})});
 assert.equal(setup.status,201);const cookie=setup.headers.get('set-cookie').split(';')[0];
 const started=fetch(runtime.url+'/api/status',{headers:{cookie}}).then(response=>response.json());
 await firstStatus.promise;
 const config=defaultSpatialConfig();config.rig.baselineMeters=3;
 const saving=await fetch(runtime.url+'/api/spatial/config',{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify({config})});
 assert.equal(saving.status,200);assert.equal((await saving.json()).applied,true);
 releaseStatus.resolve();
 assert.equal((await started).spatial.message,'after');
 assert.equal((await fetch(runtime.url+'/api/status',{headers:{cookie}}).then(response=>response.json())).spatial.message,'after');
 assert.ok(count>=2);
});
