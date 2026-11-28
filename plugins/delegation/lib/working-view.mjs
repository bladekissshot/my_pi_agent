import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {git,gitPaths} from './commands.mjs';

const identity=['-c','user.name=Pi Delegation','-c','user.email=pi-delegation@localhost'];
async function temporary(fn){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pi-working-view-'));
  try{return await fn(dir);}finally{fs.rmSync(dir,{recursive:true,force:true});}
}
// Seed a disposable index from the user's index, not just HEAD: staged ignored files,
// staged removals, executable bits and the bytes currently on disk all matter.
export async function workingTree(root,signal){
  return temporary(async dir=>{
    const index=await git(['rev-parse','--path-format=absolute','--git-path','index'],root,{signal});
    const scratch=path.join(dir,'index');fs.copyFileSync(index,scratch);
    const options={env:{...process.env,GIT_INDEX_FILE:scratch,GIT_OPTIONAL_LOCKS:'0'},timeoutMs:120000,signal};
    const g=args=>git(['-c','core.splitIndex=false','-c','core.fsmonitor=false',...args],root,options);
    if(await g(['ls-files','-u']))throw new Error('Unresolved Git index; finish resolving it before taking a working snapshot');
    await g(['add','-A','--','.']);
    return g(['write-tree']);
  });
}
export async function commitView(root,tree,base,signal){
  if(await git(['rev-parse',`${base}^{tree}`],root,{signal})===tree)return base;
  return git([...identity,'commit-tree',tree,'-p',base,'-m','Private delegation working view'],root,{signal});
}
export async function captureView(root,head,signal){
  let tree=await workingTree(root,signal);
  for(let attempt=0;attempt<3;attempt++){
    const next=await workingTree(root,signal);
    if(await git(['rev-parse','HEAD'],root,{signal})!==head)throw new Error('Parent HEAD moved while capturing working view; retry');
    if(tree===next)return commitView(root,tree,head,signal);
    tree=next;
  }
  throw new Error('Parent files kept changing while capturing a coherent working snapshot; retry');
}
export const differences=(root,a,b)=>gitPaths(['diff-tree','-r','--no-commit-id','--no-renames','--name-only','-z',a,b],root);
// A synthetic sibling of the delivery forces the merge base to be the exact dispatch
// snapshot even if the parent has committed, unstaged, or never tracked those bytes.
export async function mergeViews(root,base,oursTree,theirs,signal){
  const ours=await commitView(root,oursTree,base,signal);
  return git(['-c','merge.renames=false','merge-tree','--write-tree',ours,theirs],root,{signal,timeoutMs:120000});
}
export async function applyTreeDelta(root,from,to,check,signal){
  if(from===to){await check();return;}
  await temporary(async dir=>{
    const patch=path.join(dir,'delta.patch');
    await git(['diff','--binary','--full-index','--no-renames','--no-textconv','--no-ext-diff','--src-prefix=a/','--dst-prefix=b/',`--output=${patch}`,from,to,'--'],root,{signal,timeoutMs:120000});
    const apply=['apply','--binary','--whitespace=nowarn','-p1'];
    await git([...apply,'--check',patch],root,{signal});
    await check();
    // No --index / --cached / --reject: verify preimages again, never partially apply a rejected patch.
    await git([...apply,patch],root,{signal,timeoutMs:120000});
  });
}
// A per-worktree process-independent lock, not a per-controller mutex. Never steal a
// possibly live lock. A crash requires inspection/removal of this single empty directory.
export async function withIntegrationLock(root,fn){
  const dir=await git(['rev-parse','--absolute-git-dir'],root),lock=path.join(dir,'pi-delegation-integrate.lock');
  const end=Date.now()+30000;
  for(;;){try{fs.mkdirSync(lock);break;}catch(e){if(e.code!=='EEXIST')throw e;if(Date.now()>=end)throw new Error(`Integration still locked: ${lock}`);await sleep(50);}}
  try{return await fn();}finally{fs.rmdirSync(lock);}
}
