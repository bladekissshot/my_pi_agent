// Same long-lived SDK process; change ONLY a transitive JS dependency in a disposable plugin.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadSdk,repositoryRoot} from './sdk-loader.mjs';
import {getSettingsController} from '../lib/settings.mjs';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'pi-delegation-reload-')),pkg=path.join(tmp,'plugin'),cwd=path.join(tmp,'repo'),agentDir=path.join(tmp,'agent');
for(const p of [pkg,cwd,agentDir])fs.mkdirSync(p);
process.env.PI_CODING_AGENT_DIR=agentDir;
for(const name of ['lib','extensions','package.json'])fs.cpSync(path.join(repositoryRoot,name),path.join(pkg,name),{recursive:true});
const entry=path.join(pkg,'extensions','delegation.ts'),leaf=path.join(pkg,'lib','reload-leaf.mjs');
fs.writeFileSync(leaf,'export const version=1;');
fs.writeFileSync(path.join(pkg,'lib','reload-probe.mjs'),"export {version} from './reload-leaf.mjs';");
fs.writeFileSync(entry,"import {version} from '../lib/reload-probe.mjs';\n"+fs.readFileSync(entry,'utf8').replace('const agentDir = getAgentDir()',`pi.registerTool({name:'reload_probe',label:'probe',description:'probe',parameters:Type.Object({}),async execute(){return {content:[{type:'text',text:String(version)}],details:{}}}});\n  const agentDir = getAgentDir()`));
const {createAgentSession,DefaultResourceLoader,ModelRuntime,SettingsManager,SessionManager}=await loadSdk();
const settingsManager=SettingsManager.inMemory({}),modelRuntime=await ModelRuntime.create({modelsPath:path.join(agentDir,'models.json'),authPath:path.join(agentDir,'auth.json'),allowModelNetwork:false});
const loader=new DefaultResourceLoader({cwd,agentDir,settingsManager,noExtensions:true,additionalExtensionPaths:[pkg],noSkills:true,noContextFiles:true,noThemes:true,noPromptTemplates:true});
let session;
try{
  await loader.reload();assert.deepEqual(loader.getExtensions().errors,[]);
  ({session}=await createAgentSession({cwd,agentDir,settingsManager,modelRuntime,resourceLoader:loader,sessionManager:SessionManager.inMemory(cwd)}));
  const errors=[];await session.bindExtensions({mode:'rpc',onError:e=>errors.push(e.message)});const id=session.sessionId;
  const result=async()=>{const runner=session.extensionRunner;return (await runner.getToolDefinition('reload_probe').execute('probe',{},undefined,undefined,runner.createToolContext('probe',undefined))).content[0].text;};
  assert.equal(await result(),'1');
  const bridge=getSettingsController(path.join(agentDir,'pi-delegation'),id);
  const owner=globalThis[Symbol.for('pi-delegation/controllers/v1')].get(id);
  assert.equal(bridge.reloadBlocked(),false);
  owner.running.set('fixture',{});try{
    assert.equal(bridge.reloadBlocked(),true,'the Web host sees detached work even outside a model turn');
    await assert.rejects(bridge.execute({action:'prepareReload'}),{status:409});
  }finally{owner.running.delete('fixture');}
  assert.equal(bridge.reloadBlocked(),false);
  fs.writeFileSync(leaf,'export const version=;');await assert.rejects(bridge.execute({action:'prepareReload'}));
  assert.equal(await result(),'1','invalid source preflight keeps the installed instance usable');
  fs.writeFileSync(leaf,'export const version=2;');const before=await bridge.execute({action:'prepareReload'});assert.notEqual(before.runtime.revision,before.runtime.sourceRevision);
  await session.reload();assert.deepEqual(loader.getExtensions().errors,[]);
  assert.equal(await result(),'2','reload must execute the edited leaf, not just refresh the entry or a version label');
  const after=await getSettingsController(path.join(agentDir,'pi-delegation'),id).snapshot();
  assert.notEqual(after.runtime.instance,before.runtime.instance);assert.equal(after.runtime.revision,before.runtime.sourceRevision);
  assert.equal(session.sessionId,id);assert.deepEqual(errors,[]);
  console.log('PASS: same PID/session, unchanged TS entry, edited transitive .mjs returned 2 after reload');
}finally{if(session){await session.extensionRunner.emit({type:'session_shutdown',reason:'quit'});session.dispose();}fs.rmSync(tmp,{recursive:true,force:true});}
