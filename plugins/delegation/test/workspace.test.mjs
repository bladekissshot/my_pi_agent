import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from '../lib/commands.mjs';
import { prepareWorkspace, stageDelivery, publishDelivery, mergeDelivery, integrated } from '../lib/workspace.mjs';

async function fixture(t){
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'pi workspace '));t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const root=fs.realpathSync.native(temp),repo=path.join(root,'parent');fs.mkdirSync(repo);
  const g=(...args)=>git(args,repo);
  await g('init','-b','parent');await g('config','user.name','Test');await g('config','user.email','test@example.invalid');
  fs.writeFileSync(path.join(repo,'file'),'base');fs.writeFileSync(path.join(repo,'.gitignore'),'*.cache\n');
  if(process.platform!=='win32'){
    fs.chmodSync(path.join(repo,'file'),0o755);fs.symlinkSync('../outside',path.join(repo,'link'));
  }
  await g('add','.');await g('commit','-qm','base');
  const base=await g('rev-parse','HEAD'),signal=new AbortController().signal;
  const job=id=>({id,branch:'pi-delegation/'+id,targetRef:'refs/heads/parent',spec:{title:id},cwd:path.join(root,id),environment:{repoRoot:repo},base});
  const prepare=async j=>{j.checkout=await prepareWorkspace(j,repo,signal,()=>{});return j;};
  const deliver=async(j,file='file')=>{fs.writeFileSync(path.join(j.cwd,file),'worker');j.deliveryCommit=await publishDelivery(j,await stageDelivery(j,signal),signal);};
  return {repo,g,base,job,prepare,deliver};
}

test('workers clone only the pinned tree, isolate siblings and preserve executable/symlink semantics and fallback',async t=>{
  const {repo,g,job,prepare}=await fixture(t);
  fs.writeFileSync(path.join(repo,'file'),'staged secret');await g('add','file');fs.writeFileSync(path.join(repo,'file'),'unstaged secret');
  fs.writeFileSync(path.join(repo,'untracked.cache'),'not for children');
  const [a,b]=await Promise.all([prepare(job('a')),prepare(job('b'))]);
  for(const j of [a,b]){
    assert.equal(fs.readFileSync(path.join(j.cwd,'file'),'utf8'),'base');assert.equal(fs.existsSync(path.join(j.cwd,'untracked.cache')),false);
    assert.equal(await git(['status','--porcelain'],j.cwd),'');assert.equal(await git(['symbolic-ref','--short','HEAD'],j.cwd),j.branch);
    if(process.platform!=='win32'){assert.equal(fs.readlinkSync(path.join(j.cwd,'link')),'../outside');assert.ok(fs.statSync(path.join(j.cwd,'file')).mode&0o100);}
  }
  fs.writeFileSync(path.join(a.cwd,'file'),'only a');assert.equal(fs.readFileSync(path.join(b.cwd,'file'),'utf8'),'base');assert.equal(await g('show',':file'),'staged secret');
  const seedFile=path.join(path.dirname(a.cwd),'.pi-delegation-cow-v1','files','file');
  const firstIno=a.checkout.mode==='cow'?fs.statSync(seedFile).ino:null;
  // Change a different tracked path and delete one. Older siblings must retain the old version.
  await g('restore','--staged','file');fs.unlinkSync(path.join(repo,'.gitignore'));fs.writeFileSync(path.join(repo,'second'),'v2');
  await g('add','--','.gitignore','second');await g('commit','-qm','advance baseline');
  const next=await prepare({...job('next'),base:await g('rev-parse','HEAD')});
  assert.equal(fs.readFileSync(path.join(next.cwd,'file'),'utf8'),'base');assert.equal(fs.existsSync(path.join(next.cwd,'.gitignore')),false);
  assert.equal(fs.readFileSync(path.join(next.cwd,'second'),'utf8'),'v2');assert.equal(fs.existsSync(path.join(b.cwd,'.gitignore')),true);
  if(firstIno!==null)assert.equal(fs.statSync(seedFile).ino,firstIno,'unchanged files retain shared extents across commits');
  const old=process.env.PI_DELEGATION_CHECKOUT;process.env.PI_DELEGATION_CHECKOUT='git';
  try{const c=await prepare(job('fallback'));assert.equal(c.checkout.mode,'git');assert.equal(fs.readFileSync(path.join(c.cwd,'file'),'utf8'),'base');}
  finally{if(old===undefined)delete process.env.PI_DELEGATION_CHECKOUT;else process.env.PI_DELEGATION_CHECKOUT=old;}
});

test('pinned delivery merges divergent histories; refuses dirty/wrong branch and leaves conflict off parent index',async t=>{
  const {repo,g,base,job,prepare,deliver}=await fixture(t);
  const a=await prepare(job('first'));await deliver(a,'new-file');const b=await prepare(job('conflict'));await deliver(b);
  await g('switch','-c','not-target');await assert.rejects(mergeDelivery(a,repo),/original parent branch/);await g('switch','parent');
  fs.writeFileSync(path.join(repo,'file'),'parent');await g('add','file');
  await assert.rejects(mergeDelivery(a,repo),/staged or modified/);assert.equal(await g('show',':file'),'parent');assert.equal(await g('rev-parse','HEAD'),base);
  await g('commit','-qm','advance independently');const advanced=await g('rev-parse','HEAD');
  fs.writeFileSync(path.join(repo,'new-file'),'untracked');await assert.rejects(mergeDelivery(a,repo));assert.equal(fs.readFileSync(path.join(repo,'new-file'),'utf8'),'untracked');assert.equal(await g('rev-parse','HEAD'),advanced);
  fs.appendFileSync(path.join(repo,'.git','info','exclude'),'\n/new-file\n');
  await assert.rejects(mergeDelivery(a,repo));assert.equal(fs.readFileSync(path.join(repo,'new-file'),'utf8'),'untracked','ignored files are not disposable');
  fs.unlinkSync(path.join(repo,'new-file'));await mergeDelivery(a,repo);assert.equal(await integrated(a,repo),true);assert.equal(await g('show','HEAD:new-file'),'worker');
  const head=await g('rev-parse','HEAD');await mergeDelivery(a,repo);assert.equal(await g('rev-parse','HEAD'),head);
  await assert.rejects(mergeDelivery(b,repo),/CONFLICT/i);assert.equal(await g('rev-parse','HEAD'),head);assert.equal(await g('status','--porcelain'),'');assert.equal(await g('show',':file'),'parent');
});

test('setup budget stops a stalled checkout, publishes no ready seed and retry uses a complete baseline',async t=>{
  const {repo,g,job,prepare}=await fixture(t);
  const attr=path.join(repo,'.gitattributes');fs.writeFileSync(attr,'file filter=stall\n');await g('add','.gitattributes');await g('commit','-qm','enable filter');
  const base=await g('rev-parse','HEAD');await g('config','filter.stall.smudge',`node -e "setTimeout(()=>process.stdin.pipe(process.stdout),20000)"`);
  const old=process.env.PI_DELEGATION_CHECKOUT_TIMEOUT_MS;process.env.PI_DELEGATION_CHECKOUT_TIMEOUT_MS='2000';
  try{await assert.rejects(prepare({...job('slow'),base}),/Worker checkout .*timed out.*2000/);}
  finally{if(old===undefined)delete process.env.PI_DELEGATION_CHECKOUT_TIMEOUT_MS;else process.env.PI_DELEGATION_CHECKOUT_TIMEOUT_MS=old;}
  await g('config','--unset','filter.stall.smudge');const ok=await prepare({...job('retry'),base});assert.equal(fs.readFileSync(path.join(ok.cwd,'file'),'utf8'),'base');
});
