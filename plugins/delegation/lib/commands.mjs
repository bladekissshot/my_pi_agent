import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

export function run(command,args,{cwd,timeoutMs=30000,signal,shell=false,env}={}) {
  return new Promise((resolve,reject)=>{
    if(signal?.aborted){resolve({code:-1,stdout:'',stderr:'',timedOut:false,aborted:true});return;}
    const p=spawn(command,args,{cwd,shell,env,detached:process.platform!=='win32',windowsHide:true,stdio:['ignore','pipe','pipe']});
    let out='',err='',timedOut=false,killTimer;
    const cap=(a,b)=>(a+b).slice(-48000);
    p.stdout.setEncoding('utf8').on('data',b=>out=cap(out,b));p.stderr.setEncoding('utf8').on('data',b=>err=cap(err,b));
    const send=sig=>{try{if(process.platform==='win32')p.kill(sig);else if(p.pid)process.kill(-p.pid,sig);}catch{}};
    const kill=()=>{send('SIGTERM');killTimer??=setTimeout(()=>send('SIGKILL'),1500);killTimer.unref();};
    const timer=setTimeout(()=>{timedOut=true;kill();},timeoutMs);timer.unref();
    const abort=()=>kill(); signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)kill();
    const cleanup=()=>{clearTimeout(timer);clearTimeout(killTimer);signal?.removeEventListener('abort',abort);};
    p.on('error',e=>{cleanup();reject(e);});
    p.on('close',(code)=>{cleanup();resolve({code:code??-1,stdout:out,stderr:err,timedOut,aborted:signal?.aborted===true});});
  });
}
export async function git(args,cwd,options={}) {
  const r=await run('git',args,{cwd,...options});
  if(r.aborted)throw new Error('Git operation cancelled');
  if(r.timedOut)throw new Error(`Git ${args[0]} timed out after ${options.timeoutMs??30000} ms`);
  if(r.code!==0)throw new Error(r.stderr.trim()||r.stdout.trim()||`Git ${args[0]} failed`);
  return r.stdout.trim();
}
// Scope checks must never consume a truncated log tail or quoted/renamed paths.
const exec=promisify(execFile);
export async function gitPaths(args,cwd){
  const {stdout}=await exec('git',args,{cwd,maxBuffer:32*1024*1024,timeout:120000,encoding:'utf8'});
  return stdout.split('\0').filter(Boolean);
}
