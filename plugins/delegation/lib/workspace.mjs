import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, run } from './commands.mjs';

const helper=fileURLToPath(new URL('./cow-checkout.py',import.meta.url));
const identity=['-c','user.name=Pi Delegation','-c','user.email=pi-delegation@localhost'];
export async function prepareWorkspace(j,root,signal,onPhase){
  const budget=Number(process.env.PI_DELEGATION_CHECKOUT_TIMEOUT_MS??900000);
  if(!Number.isSafeInteger(budget)||budget<1000||budget>3600000)throw new Error('PI_DELEGATION_CHECKOUT_TIMEOUT_MS must be 1000–3600000');
  const end=Date.now()+budget;let phase='register task branch';
  const options=()=>({signal,timeoutMs:Math.max(1,end-Date.now())});
  const cmd=(args,cwd)=>git(args,cwd,options());
  try{
    signal.throwIfAborted();
    // Never populate or reset a pre-existing directory, even after an interrupted setup.
    fs.mkdirSync(j.cwd,{mode:0o700});
    await cmd(['worktree','add','--no-checkout','-b',j.branch,j.cwd,j.base],root);
    phase='prepare committed baseline';onPhase(phase);
    const sparse=await run('git',['config','--bool','core.sparseCheckout'],{cwd:j.cwd,...options()});
    if(sparse.timedOut||sparse.aborted||![0,1].includes(sparse.code))throw new Error('Could not inspect sparse-checkout configuration');
    let fallback='native clone unavailable';
    if(process.env.PI_DELEGATION_CHECKOUT==='git')fallback='ordinary Git explicitly selected';
    else if(sparse.stdout.trim()==='true')fallback='preserve sparse checkout';
    else if(['darwin','linux'].includes(process.platform)){
      await cmd(['read-tree',j.base],j.cwd);
      phase='clone committed baseline';onPhase(phase);
      let r;
      try{r=await run('python3',['-I',helper,j.base,j.cwd],{cwd:j.cwd,...options()});}
      catch(e){if(e.code!=='ENOENT')throw e;fallback='python3 unavailable';}
      if(r){
        if(r.aborted||r.timedOut)throw new Error(r.timedOut?'timed out':'cancelled');
        if(r.code===0){
          await cmd(['-c','core.fsmonitor=false','update-index','--really-refresh'],j.cwd);
          if(await cmd(['ls-files','--others','-z'],j.cwd))throw new Error('Unexpected files in cloned baseline');
          return {mode:'cow'};
        }
        if(r.code!==78)throw new Error(r.stderr.trim()||`CoW helper exited ${r.code}`);
        fallback='filesystem does not support native clones';
      }
    }
    phase='ordinary Git checkout';onPhase(`${phase}: ${fallback}`);
    // Fresh linked checkout only. Do not reset the parent or a resumed worker.
    await cmd(['read-tree','--reset','-u',j.base],j.cwd);
    return {mode:'git',reason:fallback};
  }catch(e){
    if(signal.aborted)throw e;
    throw new Error(`Worker checkout (${phase}): ${Date.now()>=end||/timed out/.test(e.message)?`timed out (${budget} ms budget)`:e.message}`);
  }
}

async function assertWorkerRef(j){
  if(await git(['symbolic-ref','HEAD'],j.cwd)!==`refs/heads/${j.branch}`||await git(['rev-parse','HEAD'],j.cwd)!==j.base)
    throw new Error('Worker branch/HEAD changed; refusing to publish unreviewed history');
}
export async function stageDelivery(j,signal){
  await assertWorkerRef(j);
  await git(['add','--all','--','.'],j.cwd,{signal,timeoutMs:120000});
  return git(['write-tree'],j.cwd,{signal});
}
export async function publishDelivery(j,tree,signal){
  await assertWorkerRef(j);
  if(tree===await git(['rev-parse',`${j.base}^{tree}`],j.cwd))return j.base;
  const oid=await git([...identity,'commit-tree',tree,'-p',j.base,'-m',`Delegation ${j.id}: ${j.spec.title}`],j.cwd,{signal});
  await git(['update-ref',`refs/heads/${j.branch}`,oid,j.base],j.cwd,{signal});
  return oid;
}
export async function checkParent(j,cwd){
  const root=fs.realpathSync.native(await git(['rev-parse','--show-toplevel'],cwd));
  if(root!==j.environment.repoRoot||!j.targetRef||await git(['symbolic-ref','-q','HEAD'],root)!==j.targetRef)
    throw new Error(`Open the original parent branch ${j.targetRef||'(dispatch had detached HEAD)'} to integrate this task`);
  return root;
}
export async function integrated(j,root){
  const r=await run('git',['merge-base','--is-ancestor',j.deliveryCommit,'HEAD'],{cwd:root});
  if(r.code===1)return false;
  if(r.code!==0)throw new Error('Cannot verify integration of the reviewed commit');
  return true;
}
export async function mergeDelivery(j,cwd){
  const root=await checkParent(j,cwd);
  if(await integrated(j,root))return;
  const head=await git(['rev-parse','HEAD'],root),oid=j.deliveryCommit;
  if(await git(['status','--porcelain','--untracked-files=no','--ignore-submodules=none'],root))throw new Error('Parent has staged or modified tracked files; left untouched');
  const gitDir=await git(['rev-parse','--absolute-git-dir'],root);
  for(const state of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-apply','rebase-merge','sequencer','BISECT_START'])
    if(fs.existsSync(path.join(gitDir,state)))throw new Error(`Parent Git operation in progress (${state}); left untouched`);
  if((await run('git',['merge-base','--is-ancestor',j.base,head],{cwd:root})).code!==0)throw new Error('Parent no longer descends from the task baseline');
  let target=oid;
  if(head!==j.base){
    // Compute conflicts entirely in the object database; do not leave a conflicted parent index.
    const tree=await git(['merge-tree','--write-tree',head,oid],root,{timeoutMs:120000});
    target=await git([...identity,'commit-tree',tree,'-p',head,'-p',oid,'-m',`Merge delegation ${j.id}`],root);
  }
  await checkParent(j,cwd);
  if(await git(['rev-parse','HEAD'],root)!==head)throw new Error('Parent HEAD moved; retry after reviewing it');
  await git(['-c','merge.autoStash=false','merge','--ff-only','--no-autostash','--no-overwrite-ignore',target],root,{timeoutMs:120000});
  if(!await integrated(j,root))throw new Error('Could not confirm integration of the reviewed commit');
}
