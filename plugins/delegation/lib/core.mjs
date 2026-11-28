import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { git, gitPaths, run } from './commands.mjs';
import {captureView} from './working-view.mjs';
import { prepareWorkspace, refreshWorkspace, stageDelivery, publishDelivery, mergeDelivery, integrated, checkParent } from './workspace.mjs';
export { git, run };

export const TERMINAL = new Set(['accepted', 'blocked', 'failed', 'cancelled', 'interrupted']);
export const BUSY = new Set(['running', 'validating', 'reporting']);
export const MAX_WORK_SLICE_MS = 30 * 60 * 1000;

export const DEFAULTS = { mode: 'off', execModel: '', execThinking: 'low', maxConcurrent: 4, taskTimeoutMs: 600000, panel: true };
export function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2)+'\n', {mode:0o600});
  fs.renameSync(tmp, file);
}
export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if(e.code === 'ENOENT') return fallback; throw new Error(`Cannot read ${path.basename(file)}: ${e.message}`); }
}
export function loadConfig(dir) {
  const c={...DEFAULTS,...readJson(path.join(dir,'config.json'),{})};
  if(!['off','auto'].includes(c.mode)) c.mode='off';
  c.maxConcurrent=Math.max(1,Math.min(8,Number(c.maxConcurrent)||4));
  delete c.maxTurns; // Older defaults may still contain a turn budget.
  c.taskTimeoutMs=Math.max(10000,Math.min(3600000,Number(c.taskTimeoutMs)||DEFAULTS.taskTimeoutMs));
  return c;
}
export function saveConfig(dir, changes) {
  const c={...loadConfig(dir),...changes};
  atomicJson(path.join(dir,'config.json'),c); return c;
}
export function blankUsage() {return {input:0,output:0,cacheRead:0,cacheWrite:0,total:0};}
export function addUsage(a, b={}) {
  for(const k of ['input','output','cacheRead','cacheWrite'])a[k]+=(Number(b[k])||0);
  a.total=a.input+a.output+a.cacheRead+a.cacheWrite;return a;
}
export function usageFromEntries(entries) {
  const u=blankUsage();const seen=new Set();
  for(const e of entries) if(e.type==='message'&&e.message?.role==='assistant'&&!seen.has(e.id)) {
    seen.add(e.id);addUsage(u,e.message.usage);
  }
  return u;
}
export function usageByModel(entries) {
  const groups={},seen=new Set();
  for(const e of entries)if(e.type==='message'&&e.message?.role==='assistant'&&!seen.has(e.id)){
    seen.add(e.id);const key=`${e.message.provider||'unknown'}/${e.message.model||'unknown'}`;
    addUsage(groups[key]??=blankUsage(),e.message.usage);
  }
  return groups;
}
function text(value, name, min=1) {
  if(typeof value!=='string'||value.trim().length<min)throw new Error(`Spec requires ${name}`);
  return value.trim();
}
function textList(value,name,min=1) {
  if(!Array.isArray(value)||value.length<min)throw new Error(`Spec requires ${name}`);
  return value.map(v=>text(v,name));
}
function validateEnvironment(raw) {
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('Spec requires an environment with expectedRepoRoot and requiredFiles');
  const expectedRepoRoot=text(raw.expectedRepoRoot,'environment.expectedRepoRoot');
  if(!path.isAbsolute(expectedRepoRoot)||/[\x00-\x1f]/.test(expectedRepoRoot))throw new Error('environment.expectedRepoRoot must be an absolute local path');
  const requiredFiles=[...new Set(textList(raw.requiredFiles,'environment.requiredFiles',0))];
  if(requiredFiles.length>32||requiredFiles.some(file=>/[\\:*?\x00-\x1f]/.test(file)||file.split('/').some(part=>!part||part==='.'||part==='..'||part.toLowerCase()==='.git'))){
    throw new Error('environment.requiredFiles must contain at most 32 exact repository-relative file paths');
  }
  const {expectedBase,minNodeMajor}=raw;
  if(expectedBase!==undefined&&(typeof expectedBase!=='string'||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(expectedBase)))throw new Error('environment.expectedBase must be a full Git commit ID');
  if(minNodeMajor!==undefined&&(!Number.isSafeInteger(minNodeMajor)||minNodeMajor<1))throw new Error('environment.minNodeMajor must be a positive integer');
  return {expectedRepoRoot,requiredFiles,...(expectedBase===undefined?{}:{expectedBase:expectedBase.toLowerCase()}),...(minNodeMajor===undefined?{}:{minNodeMajor})};
}

export class TaskEnvironmentError extends Error {}
export function assertExpectedRepo(actual,expected) {
  const root=fs.realpathSync.native(actual);
  let target;
  try{target=fs.realpathSync.native(expected);}catch{throw new TaskEnvironmentError(`Expected repository is not accessible: ${expected}. Session repository: ${root}. No cross-repository delegation.`);}
  if(path.relative(root,target))throw new TaskEnvironmentError(`Repository mismatch: task expects ${target}; session uses ${root}. Open a session in the expected repository.`);
  return root;
}
function assertExpectedBase(env,actual) {
  if(env.expectedBase&&env.expectedBase!==actual)throw new TaskEnvironmentError(`Baseline mismatch: task expects ${env.expectedBase}; checkout has ${actual}. Review the new baseline before dispatching again.`);
}
async function verifyWorkerEnvironment(j,root,signal) {
  const env=j.spec.environment;
  const checkout=fs.realpathSync.native(j.cwd);
  const top=fs.realpathSync.native(await git(['rev-parse','--show-toplevel'],checkout));
  const common=['rev-parse','--path-format=absolute','--git-common-dir'];
  const [parentGit,workerGit,head]=await Promise.all([git(common,root),git(common,checkout),git(['rev-parse','HEAD'],checkout)]);
  if(path.relative(checkout,top)||path.relative(fs.realpathSync.native(parentGit),fs.realpathSync.native(workerGit)))throw new TaskEnvironmentError('Worker checkout no longer belongs to the expected repository');
  if(head!==j.base)throw new TaskEnvironmentError(`Worker checkout changed HEAD: expected ${j.base}; found ${head}`);
  assertExpectedBase(env,j.parentHead??head);
  for(const file of env.requiredFiles){
    signal.throwIfAborted();
    const target=path.join(checkout,file);
    try{
      // Git may check out a committed symlink as plain text on Windows.
      const entry=await git(['ls-tree','--full-tree',head,'--',`:(literal)${file}`],checkout);
      if(!/^100(?:644|755) blob [a-f0-9]+\t/.test(entry)||path.relative(target,fs.realpathSync.native(target))||!fs.lstatSync(target).isFile())throw new Error();
    }catch{throw new TaskEnvironmentError(`Required file ${file} is not a regular file present in worker baseline ${head}. Check the working snapshot and ignore rules.`);}
  }
  let nodeVersion;
  if(env.minNodeMajor!==undefined){
    const result=await run('node',['--version'],{cwd:checkout,signal,timeoutMs:5000}).catch(()=>null);
    signal.throwIfAborted();
    const version=result?.code===0&&result.stdout.trim().match(/^v(\d+)\.\d+\.\d+(?:[-+][\w.+-]+)?$/);
    if(!version||Number(version[1])<env.minNodeMajor)throw new TaskEnvironmentError(`Expected Node.js ${env.minNodeMajor}+ on worker PATH; found ${version?.[0]||'no usable node executable'}.`);
    nodeVersion=version[0];
  }
  return {repoRoot:root,checkout,base:head,requiredFiles:env.requiredFiles,...(nodeVersion?{nodeVersion}:{})};
}

export function validateSpec(raw) {
  if(!raw||typeof raw!=='object')throw new Error('A detailed spec is required');
  const spec={
    environment:validateEnvironment(raw.environment),
    title:text(raw.title,'title'),goal:text(raw.goal,'goal',12),
    context:text(raw.context,'context',12),kind:raw.kind||'implementation',
    requirements:textList(raw.requirements,'requirements'),
    constraints:textList(raw.constraints,'constraints'),
    allowedPaths:textList(raw.allowedPaths,'allowedPaths'),
    acceptance:raw.acceptance,
    dependencies:raw.dependencies?textList(raw.dependencies,'dependencies',0):[],
  };
  if(!['implementation','analysis'].includes(spec.kind))throw new Error('Unknown task kind');
  for(const p of spec.allowedPaths) {
    if(path.isAbsolute(p)||p.includes('\\')||p.split('/').some(s=>s==='..'||s==='.')||/[*?]/.test(p.split('/')[0])||p==='.git'||p.startsWith('.git/'))throw new Error('allowedPaths must name bounded relative files/directories, not the whole repository');
  }
  if(!Array.isArray(spec.acceptance)||!spec.acceptance.length)throw new Error('Spec requires acceptance criteria');
  spec.acceptance=spec.acceptance.map(a=>({description:text(a.description,'acceptance description'),...(a.command?.trim()?{command:a.command.trim()}:{}),expected:text(a.expected,'expected result')}));
  if(spec.kind==='implementation'&&!spec.acceptance.some(a=>a.command))throw new Error('Implementation specs need at least one executable validation command');
  if(JSON.stringify(spec).length>60000)throw new Error('Spec too large; provide focused context');
  return spec;
}
export function allowedPath(relative, selectors) {
  if(relative.split('/').some(p=>p==='..'||p==='.')||relative.includes('\\')||path.isAbsolute(relative)||relative==='.git'||relative.startsWith('.git/'))return false;
  return selectors.some(s=>{
    if(s.endsWith('/')) return relative.startsWith(s);
    let pattern='';
    for(let i=0;i<s.length;i++){
      if(s[i]==='*'&&s[i+1]==='*'){
        i++;if(s[i+1]==='/'){i++;pattern+='(?:.*/)?';}else pattern+='.*';
      }else if(s[i]==='*')pattern+='[^/]*';
      else if(s[i]==='?')pattern+='[^/]';
      else pattern+=s[i].replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    }
    return new RegExp('^'+pattern+'$').test(relative);
  });
}
export function elapsed(node, now=Date.now()) {return (node.activeMs||0)+(node.activeSince?now-node.activeSince:0);}
const states={off:'关闭',idle:'待命',running:'运行',validating:'验证',reporting:'正在取报告',paused:'待主模型决定',queued:'排队',waiting:'等待依赖',review:'待验收',accepted:'已验收',blocked:'阻塞',failed:'失败',cancelled:'取消',interrupted:'中断'};
const marks={running:'●',validating:'◉',review:'◇',accepted:'✓',blocked:'!',failed:'×',interrupted:'!',queued:'○',waiting:'○'};
export function fmtNumber(n=0){return n>=1000000?(n/1000000).toFixed(2)+'m':n>=1000?(n/1000).toFixed(1)+'k':String(n);}
export function fmtTime(ms=0){const s=Math.floor(ms/1000);return s>=3600?`${Math.floor(s/3600)}h ${Math.floor(s%3600/60)}m`:s>=60?`${Math.floor(s/60)}m ${s%60}s`:`${s}s`;}
export function treeLines(state,config,now=Date.now(),color=true) {
  const paint=(code,s)=>color?`\x1b[${code}m${s}\x1b[0m`:s;
  const jobs=Object.values(state.jobs);const u={...state.parent.usage};
  for(const j of jobs)addUsage(u,j.usage);
  const totalTime=elapsed(state.parent,now)+jobs.reduce((s,j)=>s+elapsed(j,now),0);
  const active=jobs.filter(j=>BUSY.has(j.status)).length;
  const blocked=jobs.filter(j=>['blocked','failed','interrupted'].includes(j.status)).length;
  const stats=(usage,node)=>`↑${fmtNumber(usage.input)} ↓${fmtNumber(usage.output)} 缓存${fmtNumber(usage.cacheRead+usage.cacheWrite)} · ${fmtTime(elapsed(node,now))}`;
  const mainUsage=state.parent.byModel?.[state.parent.model]||state.parent.usage;
  const mainTime=state.parent.modelTimes?.[state.parent.model]||state.parent;
  const lines=[paint('1;36',`${config.mode.toUpperCase()} · ${active} 运行 ${blocked} 阻塞 · 并发上限 ${config.maxConcurrent} · 合计 ${fmtNumber(u.total)} tokens · 累计执行 ${fmtTime(totalTime)}`),
    paint('1',`主模型 ${state.parent.model||'未选择'} [${states[state.parent.status]||state.parent.status}] · ${stats(mainUsage,mainTime)}`)];
  if(config.mode==='auto'&&state.lastSkip)lines.push(`│ 最近一次未派工：${state.lastSkip}`);
  const visible=jobs.slice(-12);
  if(Object.keys(state.parent.byModel||{}).length>1)for(const [model,usage] of Object.entries(state.parent.byModel)){
    if(model!==state.parent.model)lines.push(`│ 历史主模型 ${model} · ${stats(usage,state.parent.modelTimes?.[model]||{})}`);
  }
  visible.forEach((j,i)=>{
    const last=i===visible.length-1,prefix=last?'└─':'├─',indent=last?'   ':'│  ';
    const c=['blocked','failed','interrupted'].includes(j.status)?'31':j.status==='accepted'?'32':BUSY.has(j.status)?'36':'33';
    const title=j.spec.title.replace(/[\r\n\x1b]/g,' ').slice(0,26);
    lines.push(`${prefix} ${paint(c,`${marks[j.status]||'○'} ${states[j.status]||j.status}`)} ${title} · ${j.model} · ${stats(j.usage,j)}`);
    if(j.reason&&['blocked','failed','interrupted','cancelled'].includes(j.status))lines.push(`${indent}${j.id}: ${j.reason.replace(/[\r\n\x1b]/g,' ').slice(0,110)}`);
  });
  if(!jobs.length)lines.push(`└─ 执行模型 ${config.execModel||'尚未选择'}  ·  尚无委派任务`);
  if(jobs.length>visible.length)lines.push(`另有 ${jobs.length-visible.length} 个历史任务，可用 /delegation status 查看。`);
  lines.push('已结算用量：↑输入 ↓输出；累计含工具/验证，并行不等于墙钟。/delegation status 查看详情。');
  return lines;
}

export class Coordinator {
  constructor({dir,sessionId,cwd,runner,changed=()=>{},notify=()=>{},config}) {
    this.dir=dir;this.cwd=cwd;this.runner=runner;this.changed=changed;this.notify=notify;
    this.config=config||{...loadConfig(dir),mode:'off'};this.file=path.join(dir,'runs',sessionId+'.json');
    this.state=readJson(this.file,{version:1,sessionId,cwd,createdAt:Date.now(),parent:{model:'',status:'idle',usage:blankUsage(),activeMs:0},jobs:{}});
    this.config={...this.config,...this.state.config};
    delete this.config.maxTurns; // Restored sessions use the same time-only policy.
    this.active=new Map();this.closed=false;
    this.handoffAfterMs=MAX_WORK_SLICE_MS;this.reportGraceMs=30000;
    for(const j of Object.values(this.state.jobs))if(BUSY.has(j.status)||['queued','waiting'].includes(j.status)){
      if(j.status==='reporting'&&j.checkpoint){j.status='paused';j.reason='报告收集被重启打断；请检查已保存的运行快照后决定。';continue;}
      j.activeMs=elapsed(j,this.state.updatedAt||j.activeSince||Date.now());delete j.activeSince;j.status='interrupted';j.reason='宿主已重启；任务未自动重放，请检查工作树后重新派发。';
    }
    if(this.state.parent.activeSince){this.state.parent.activeMs=elapsed(this.state.parent,this.state.updatedAt||this.state.parent.activeSince);delete this.state.parent.activeSince;}
    for(const item of Object.values(this.state.parent.modelTimes||{}))if(item.activeSince){item.activeMs=elapsed(item,this.state.updatedAt||item.activeSince);delete item.activeSince;}
    this.state.parent.status='idle';this.persist();
  }
  persist(patch={}){
    const next={...this.state,...patch,updatedAt:Date.now(),config:this.config};
    atomicJson(this.file,next);Object.assign(this.state,next);this.changed();
  }
  // One in-process coordinator owns this run. Only its tool bindings supply the author.
  handoff(author,{action,kind,to,replyTo,questionId,text,before}){
    if(this.closed)throw new Error('Coordinator is closed');
    const member=id=>typeof id==='string'&&(id==='main'||Object.hasOwn(this.state.jobs,id));
    if(!member(author))throw new Error('Unknown handoff author');
    const records=this.state.handoffs??[];
    if(action==='inbox'){
      if([kind,to,replyTo,text].some(v=>v!==undefined))throw new Error('inbox accepts only questionId or before');
      if(questionId!==undefined){
        const q=records.find(r=>r.id===questionId&&r.kind==='ask'&&(r.from===author||r.to===author));
        if(!q||before!==undefined)throw new Error('Use a question ID from your own exchange, without before');
        return {entries:[q,...records.filter(r=>r.replyTo===q.id)]};
      }
      if(before!==undefined&&(!Number.isSafeInteger(before)||before<1))throw new Error('Invalid inbox cursor');
      const mine=records.filter(r=>r.to===author),end=before===undefined?mine.length:Math.min(before-1,mine.length);
      const start=Math.max(0,end-16);
      return {entries:mine.slice(start,end),...(start?{before:start+1}:{})};
    }
    if(action!=='post'||questionId!==undefined||before!==undefined)throw new Error('Use post for a directed ask or confirm');
    const note=typeof text==='string'?text.trim():'';
    if(!note||note.length>600)throw new Error('Provide 1–600 characters of handoff text');
    if(kind==='ask'&&replyTo===undefined){
      if(!member(to)||to===author)throw new Error('Recipient must be main or another task in this parent session');
    }else if(kind==='confirm'&&to===undefined){
      const q=records.find(r=>r.kind==='ask'&&r.id===replyTo);
      if(!q||q.to!==author)throw new Error('Only the addressed recipient may confirm a known question');
      const prior=records.find(r=>r.replyTo===q.id);
      if(prior){if(prior.text===note)return prior;throw new Error('Question already answered; ask a new question to clarify');}
      to=q.from;
    }else throw new Error('Directed ask requires to; directed confirm requires only replyTo');
    const entry={id:(kind==='ask'?'q-':'r-')+crypto.randomUUID(),at:Date.now(),kind,from:author,to,...(replyTo?{replyTo}:{}),text:note};
    this.persist({handoffs:[...records,entry]});return entry;
  }
  updateParent(model,usage,status,byModel){
    const parent=this.state.parent,now=Date.now();
    parent.modelTimes??={};
    const old=parent.modelTimes[parent.model];
    if(old?.activeSince){old.activeMs=elapsed(old,now);delete old.activeSince;}
    if((status||parent.status)==='running'){
      parent.modelTimes[model]??={activeMs:0};parent.modelTimes[model].activeSince=now;
    }
    if(byModel)parent.byModel=byModel;
    Object.assign(this.state.parent,{model,usage});
    if(status==='running'&&!this.state.parent.activeSince)this.state.parent.activeSince=Date.now();
    if(status&&status!=='running'&&this.state.parent.activeSince){this.state.parent.activeMs=elapsed(this.state.parent);delete this.state.parent.activeSince;}
    if(status)this.state.parent.status=status;
    this.persist();
  }
  configure(changes){
    this.config={...this.config,...changes};
    if(changes.mode==='off')for(const j of Object.values(this.state.jobs))if(['queued','waiting'].includes(j.status)){j.status='cancelled';j.reason='委派已关闭，未启动任务已取消。';}
    this.persist();this.pump();
  }
  async submit(raw,model=this.config.execModel,signal){
    if(this.closed||this.config.mode!=='auto')throw new Error('Delegation is off. The user must enable it with /delegation auto.');
    if(!model)throw new Error('Choose an execution model with /delegation exec provider/model.');
    const spec=validateSpec(raw);
    const root=assertExpectedRepo(await git(['rev-parse','--show-toplevel'],this.cwd),spec.environment.expectedRepoRoot);
    if(spec.environment.expectedBase)assertExpectedBase(spec.environment,await git(['rev-parse','HEAD'],root));
    signal?.throwIfAborted();
    if(this.closed||this.config.mode!=='auto')throw new Error('Delegation was disabled before submission');
    for(const dep of spec.dependencies)if(!this.state.jobs[dep])throw new Error(`Unknown dependency ${dep}`);
    const ref=await run('git',['symbolic-ref','-q','HEAD'],{cwd:root,signal});
    if(![0,1].includes(ref.code)||ref.aborted||ref.timedOut)throw new TaskEnvironmentError('Could not identify the parent branch');
    const targetRef=ref.code===0?ref.stdout.trim():null;
    if(!targetRef&&spec.kind==='implementation')throw new TaskEnvironmentError('Dispatch implementation tasks from a named parent branch, not detached HEAD');
    signal?.throwIfAborted();
    if(this.closed||this.config.mode!=='auto')throw new Error('Delegation was disabled before submission');
    const id='t-'+crypto.randomUUID().slice(0,8);
    const task={id,model,spec,targetRef,specHash:crypto.createHash('sha256').update(JSON.stringify(spec)).digest('hex'),status:'queued',usage:blankUsage(),activeMs:0,createdAt:Date.now(),config:{thinking:this.config.execThinking,timeoutMs:this.config.taskTimeoutMs}};
    this.state.jobs[id]=task;
    atomicJson(path.join(this.dir,'specs',this.state.sessionId,id+'.json'),{id,hash:task.specHash,spec});
    this.persist();this.pump();return task;
  }
  pump(){
    if(this.closed||this.config.mode!=='auto')return;
    for(const j of Object.values(this.state.jobs)){
      if(!['queued','waiting'].includes(j.status)||this.active.has(j.id))continue;
      const deps=j.spec.dependencies.map(id=>this.state.jobs[id]);
      if(deps.some(d=>['blocked','failed','cancelled','interrupted'].includes(d.status))){j.status='blocked';j.reason='前置任务阻塞，需要主模型处理。';this.persist();continue;}
      if(deps.some(d=>d.status!=='accepted')){j.status='waiting';j.reason='等待前置任务验收。';this.persist();continue;}
      if(this.active.size>=this.config.maxConcurrent)break;
      const controller=new AbortController();this.active.set(j.id,{controller});
      j.status='running';delete j.reason;j.activeSince=Date.now();
      this.persist();this.execute(j,controller).catch(e=>{j.status='failed';j.reason=e.message;this.finish(j);});
    }
  }
  // The same gate handles an on-demand summary and the non-extendible work-slice deadline.
  checkpoint(j,why){
    const a=this.active.get(j.id);
    if(!a||j.status!=='running'||a.checkpoint)throw new Error('Only a running task can enter a checkpoint');
    j.status='reporting';j.reason=why;
    j.activeMs=elapsed(j);delete j.activeSince;
    const id=crypto.randomUUID(),fallback={id,at:Date.now(),reason:why,source:'runtime',summary:`No worker narrative available. Last observed: ${j.activity||'worker setup'}; ${j.turns||0} assistant turns. Inspect ${j.cwd||'task status'} and available evidence before deciding.`};
    j.checkpoint=fallback;this.persist();
    // Stop work first. The only subsequent model call before a decision is a tool-free report.
    a.controller.abort(why);a.reportAbort=new AbortController();
    const signal=a.reportAbort.signal;
    a.checkpoint=(async()=>{
      const timer=setTimeout(()=>a.reportAbort.abort('Worker report timed out'),this.reportGraceMs);timer.unref();
      try{
        if(a.summarize){
          const r=await Promise.race([a.summarize(signal,why),new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error(String(signal.reason))),{once:true}))]);
          if(r?.summary?.trim()&&!signal.aborted){j.checkpoint={...fallback,source:'worker',summary:r.summary.trim().slice(0,3200)};
            if(r.usage){addUsage(j.reportUsage??=blankUsage(),r.usage);addUsage(j.usage,r.usage);}}
        }
      }catch{/* A stalled/offline provider must never release the gate. */}
      finally{clearTimeout(timer);}
      if(this.closed||j.status!=='reporting')return;
      j.status='paused';j.reason='工作已暂停。主模型须阅读检查点报告，选择停止或明确继续。';this.persist();this.notify(j);
    })();
  }
  async steer(id,action,instruction='',checkpointId){
    const j=this.state.jobs[id];if(!j||this.closed||this.config.mode!=='auto')throw new Error('No controllable task in this main session');
    const note=instruction.trim();if(note.length>2000)throw new Error('Keep the guidance under 2000 characters');
    if(j.status==='paused'&&checkpointId!==j.checkpoint?.id)throw new Error('Read the latest checkpoint report and supply its checkpointId before deciding');
    if(action==='stop'){
      if(j.status==='reporting')throw new Error('A checkpoint report is pending; read it before deciding');
      if(!['running','queued','waiting','validating','paused'].includes(j.status))throw new Error('Task is no longer active');
      this.cancel(id,note?`Stopped by main agent: ${note}`:'Stopped by main agent');return 'Stop requested; no further work is authorized.';
    }
    if(action==='continue'){
      if(j.status!=='paused'||!note)throw new Error('Continue requires a paused task and an explicit bounded next step');
      if(!j.spec.environment)throw new TaskEnvironmentError('This older task lacks a verified environment. Inspect partial work and submit a new task with the required environment.');
      j.pendingGuidance=note;j.status='queued';delete j.reason;this.persist();this.pump();return 'Continuation queued in the same worktree, with a new bounded work slice.';
    }
    if(action==='summary'){this.checkpoint(j,note||'Main model requested a progress report');return 'Ordinary work stopped. A checkpoint report will arrive for your decision.';}
    if(action!=='guide'||!note||!['queued','waiting','running'].includes(j.status))throw new Error('Guidance requires an unfinished working task and an instruction');
    const a=this.active.get(id);
    if(a?.guide&&!a.controller.signal.aborted){await a.guide(note);return 'Steering queued for the next worker turn; not an acknowledgment.';}
    j.pendingGuidance=[j.pendingGuidance,note].filter(Boolean).join('\n').slice(-4000);this.persist();return 'Guidance recorded for worker startup.';
  }
  async execute(j,controller){
    const signal=controller.signal,a=this.active.get(j.id);
    let validationTimeout,timeout;
    const progress=patch=>{if(!this.closed){Object.assign(j,patch,patch.usage?{usage:addUsage({...patch.usage},j.reportUsage)}:{});this.persist();}};
    try{
      if(!j.spec.environment)throw new TaskEnvironmentError('Task has no verified environment; submit a new task.');
      const root=assertExpectedRepo(await git(['rev-parse','--show-toplevel'],this.cwd),j.spec.environment.expectedRepoRoot);
      if(!j.worktreeReady){
        j.parentHead=await git(['rev-parse','HEAD'],root);
        assertExpectedBase(j.spec.environment,j.parentHead);
        j.base=await captureView(root,j.parentHead,signal);
        j.branch=`pi-delegation/${j.id}`;
        j.cwd=path.join(path.dirname(root),path.basename(root)+'-pi-workers',j.id);
        fs.mkdirSync(path.dirname(j.cwd),{recursive:true});
        if(j.targetRef&&await git(['symbolic-ref','-q','HEAD'],root)!==j.targetRef)throw new TaskEnvironmentError('Parent branch changed since dispatch; resubmit on the intended branch');
        j.checkout=await prepareWorkspace(j,root,signal,activity=>progress({activity}));j.worktreeReady=true;
      }
      signal.throwIfAborted();
      delete j.environment;
      j.environment=await verifyWorkerEnvironment(j,root,signal);
      signal.throwIfAborted();
      this.persist();
      timeout=setTimeout(()=>{if(!signal.aborted&&j.status==='running')this.checkpoint(j,'Worker hit the work-slice deadline without a delivery');},Math.min(MAX_WORK_SLICE_MS,this.handoffAfterMs));timeout.unref();
      const result=await this.runner(j,{root,signal,control:a,onProgress:progress,refresh:async()=>{
        await refreshWorkspace(j,root,signal);j.environment=await verifyWorkerEnvironment(j,root,signal);this.persist();return j.environment;
      },handoff:input=>{signal.throwIfAborted();return this.handoff(j.id,input);}});
      if(signal.aborted)throw new Error(String(signal.reason||'Cancelled'));
      progress(result);clearTimeout(timeout);
      if(result.report?.status==='blocked'){j.status='blocked';j.reason=result.report.summary;return;}
      if(result.report?.status!=='submitted'){j.status='blocked';j.reason=result.error||'执行模型未提交结构化结果，请主模型检查。';return;}
      j.status='validating';this.persist();
      validationTimeout=setTimeout(()=>controller.abort('Validation time budget exceeded'),j.config.timeoutMs);validationTimeout.unref();
      await this.checkScope(j);
      // Older paused tasks did not pin a parent branch: keep their manual integration contract.
      const writes=j.spec.kind==='implementation'&&!!j.targetRef;
      const tree=writes?await stageDelivery(j,signal):null;
      j.validation=[];
      for(const check of j.spec.acceptance){
        if(!check.command){j.validation.push({...check,manual:true});continue;}
        const r=await run(check.command,[],{cwd:j.cwd,shell:true,timeoutMs:Math.min(j.config.timeoutMs,120000),signal});
        j.validation.push({...check,...r});this.persist();
        if(r.code!==0||r.timedOut||r.aborted)throw new Error('Validation failed: '+check.description);
      }
      await this.checkScope(j);
      signal.throwIfAborted();
      if(writes){
        if(await stageDelivery(j,signal)!==tree)throw new Error('Validation changed the delivery tree; refusing to publish untested contents');
        const staged=await gitPaths(['diff-tree','-r','--no-renames','--name-only','-z',j.base,tree],j.cwd);
        if(staged.some(p=>!allowedPath(p,j.spec.allowedPaths)))throw new Error('Staged changes outside spec; refusing to publish');
        j.deliveryCommit=await publishDelivery(j,tree,signal);j.changedFiles=staged;
      }
      j.status='review';j.reason='执行检查已完成，等待主模型审查 diff、集成与验收。';
    }catch(e){if(!a.checkpoint&&!this.closed){j.status=signal.aborted?'cancelled':'blocked';j.reason=String(signal.reason||e.message);if(!signal.aborted&&e instanceof TaskEnvironmentError)j.blockedBy='environment';}}
    finally{
      clearTimeout(timeout);clearTimeout(validationTimeout);
      if(a.checkpoint){await a.checkpoint;this.active.delete(j.id);if(!this.closed){this.persist();this.pump();}}
      else this.finish(j);
    }
  }
  async checkScope(j){
    const diff=await gitPaths(['diff','--no-renames','--name-only','-z',j.base],j.cwd);
    const extra=await gitPaths(['ls-files','--others','--exclude-standard','-z'],j.cwd);
    j.changedFiles=[...new Set([...diff,...extra])];
    const outside=j.changedFiles.filter(p=>!allowedPath(p,j.spec.allowedPaths));
    if(outside.length)throw new Error('Changes outside spec: '+outside.join(', '));
    if(j.spec.kind==='analysis'&&j.changedFiles.length)throw new Error('Analysis worker changed tracked/untracked files');
  }
  finish(j){
    if(j.activeSince){j.activeMs=elapsed(j);delete j.activeSince;}j.finishedAt=Date.now();
    this.active.delete(j.id);if(this.closed)return;this.persist();
    if(!this.closed)this.notify(j);
    this.pump();
  }
  async review(id,decision,evidence){
    const j=this.state.jobs[id];if(!j)throw new Error('Unknown task');
    if(decision==='accept'||decision==='merge'){
      if(j.status!=='review')throw new Error('Only a submitted, validated task can be accepted');
      if(typeof evidence!=='string'||evidence.trim().length<20)throw new Error('Record concrete diff/integration/acceptance evidence');
      if(decision==='merge'){
        if(!j.deliveryCommit)throw new Error('No validated branch delivery to merge');
        await mergeDelivery(j,this.cwd);j.mergeEvidence=evidence;
        j.reason=j.appliedTree?'已合入父工作区，暂存区未变，等待集成验证。':'已合入父分支，等待集成验证。';
      }else{
        if(j.deliveryCommit&&!(await integrated(j,await checkParent(j,this.cwd))))throw new Error('Reviewed commit is not integrated; merge it before acceptance');
        j.status='accepted';j.reason='主模型已验收';j.reviewEvidence=evidence;
      }
    }else if(decision==='block'){
      if(BUSY.has(j.status)||j.status==='paused')throw new Error('Stop the task through the active controller before blocking');
      j.status='blocked';j.reason=text(evidence,'block reason');
    }else throw new Error('Unknown review decision');
    this.persist();this.pump();return j;
  }
  cancel(id,reason='Stopped by user'){
    const j=this.state.jobs[id];if(!j)throw new Error('Unknown task');
    if(['paused','reporting'].includes(j.status)||this.active.get(id)?.checkpoint){
      j.status='cancelled';j.reason=reason;this.active.get(id)?.reportAbort?.abort(reason);this.persist();this.pump();
    }else if(this.active.has(id))this.active.get(id).controller.abort(reason);
    else if(['queued','waiting'].includes(j.status)){j.status='cancelled';j.reason=reason;this.persist();this.pump();}
  }
  async wait(ids,timeoutMs=25000){
    const end=Date.now()+Math.min(30000,Math.max(0,timeoutMs));
    while(Date.now()<end&&ids.some(id=>{const j=this.state.jobs[id];return j&&['running','validating','reporting','queued','waiting'].includes(j.status);}))await new Promise(r=>setTimeout(r,200));
    return ids.map(id=>this.state.jobs[id]).filter(Boolean);
  }
  close(){
    if(this.closed)return;this.closed=true;
    for(const a of this.active.values()){a.controller.abort('Host session closed');a.reportAbort?.abort('Host session closed');}
    for(const j of Object.values(this.state.jobs))if(BUSY.has(j.status)||['queued','waiting'].includes(j.status)){
      if(j.status==='reporting'&&j.checkpoint){j.status='paused';j.reason='会话关闭，检查点快照已保留。';continue;}
      j.activeMs=elapsed(j);delete j.activeSince;j.status='interrupted';j.reason='宿主会话已关闭；请检查工作树后重新派发。';
    }
    this.updateParent(this.state.parent.model,this.state.parent.usage,'idle');
  }
}
