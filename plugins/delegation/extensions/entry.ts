import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

// Pi can cache the entry factory and Node caches native ESM by resolved URL. Do
// this in the factory (not at import time), and give ALL local dependencies of
// one generation a new path. The SDK still loads the TS; there is no build step.
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
function sources(){
  const files=new Map<string,Buffer>();
  function walk(folder:string){
    for(const item of fs.readdirSync(path.join(root,folder),{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name,'en'))){
      const key=folder+'/'+item.name;
      if(item.isDirectory())walk(key);
      else if(item.isFile()&&key!=='extensions/entry.ts'&&!key.endsWith('.d.mts'))files.set(key,fs.readFileSync(path.join(root,key)));
      else if(item.isSymbolicLink())throw new Error('Delegation runtime source cannot be a symlink: '+key);
    }
  }
  walk('extensions');walk('lib');
  const hash=createHash('sha256');for(const [key,bytes] of files)hash.update(key+'\0'+bytes.length+'\0').update(bytes);
  return {files,revision:hash.digest('hex')};
}
type Generation={revision:string,install:(pi:ExtensionAPI,runtime:RuntimeInfo)=>void};
type RuntimeInfo={revision:string,instance:string,diskRevision:()=>string,prepare:()=>Promise<string>};
type Store={dir:string,good?:Generation};
function store():Store{
  const stores:Map<string,Store>=((globalThis as any)[Symbol.for('pi-delegation/source-images/v1')]??=new Map());
  let s=stores.get(root);
  if(!s){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pi-delegation-code-'));s={dir};stores.set(root,s);
    process.once('exit',()=>{try{fs.rmSync(dir,{recursive:true,force:true});}catch{/* OS temp cleanup */}});}
  return s;
}
async function load(s:Store):Promise<Generation>{
  const {revision,files}=sources();if(s.good?.revision===revision)return s.good;
  const dir=path.join(s.dir,revision);
  if(!fs.existsSync(dir)){
    const pending=fs.mkdtempSync(path.join(s.dir,'loading-'));
    try{
      for(const [key,bytes] of files){const file=path.join(pending,key);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes);}
      fs.renameSync(pending,dir);
    }catch(e){fs.rmSync(pending,{recursive:true,force:true});throw e;}
  }
  const mod=await import(pathToFileURL(path.join(dir,'extensions','delegation.ts')).href);
  if(typeof mod.default!=='function')throw new Error('Invalid Delegation extension entry');
  return {revision,install:mod.default};
}
export default async function(pi:ExtensionAPI){
  const s=store();let g:Generation;
  try{g=await load(s);}catch(e){if(!s.good)throw e;g=s.good;console.warn('[delegation] Failed to load updated source, keeping last working generation:',e);}
  g.install(pi,{revision:g.revision,instance:randomUUID(),diskRevision:()=>sources().revision,prepare:async()=>(await load(s)).revision});
  s.good=g;
}
