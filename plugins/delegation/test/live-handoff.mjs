import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { git } from '../lib/core.mjs';

// Two real SDK sessions. The pickup barrier makes the deliberately pull-only scenario
// deterministic, without injecting any message, answer, or tool call into either model.
export async function verifyLiveHandoff(session,c,cwd){
  const marker='END-'+randomBytes(4).toString('hex');
  fs.writeFileSync(path.join(cwd,'contract.txt'),`pagination_end=${marker}\n`);
  await git(['add','contract.txt'],cwd);await git(['commit','-qm','test contract'],cwd);
  const repo=await git(['rev-parse','--show-toplevel'],cwd);
  const pickup=Promise.withResolvers(),runner=c.runner;
  c.runner=async(job,options)=>{await pickup.promise;options.signal.throwIfAborted();return runner(job,options);};
  c.notify=()=>{}; // Drive the two main turns explicitly; completion should not race the final lookup.
  const calls=[];
  const off=session.subscribe(e=>{
    if(e.type!=='tool_execution_end'||e.isError)return;
    calls.push({name:e.toolName,result:e.result.details});
    if(e.result.details?.handoff?.kind==='ask')pickup.resolve();
  });
  const timer=setTimeout(()=>{c.close();pickup.resolve();void session.abort();},150000);
  try{
    await session.prompt(`Small live handoff test. Git root verified by the fixture: ${repo}. Use delegate_task exactly once (kind analysis), for a read-only contract reviewer in that repository. Required file and allowed path: contract.txt. The worker must read its team_board inbox at pickup, read contract.txt and answer the addressed question with post kind=confirm, replyTo the question ID, giving the exact pagination_end marker and contract.txt:1 as evidence; then worker_report submitted. Do not read contract.txt yourself. Once delegate_task returns, use team_board post kind=ask with to=the new task ID asking for the exact pagination_end marker. No waiting or polling: finish this turn with the question ID. The test driver releases the worker on the directed ask.`);
    const jobs=Object.values(c.state.jobs);assert.equal(jobs.length,1,'the real main model must delegate one task');
    const [job]=jobs, [q]=c.state.handoffs??[];
    assert(q&&q.kind==='ask'&&q.from==='main'&&q.to===job.id,'main did not address a question to the worker');
    await c.wait([job.id],30000);
    while(!c.closed&&c.active.size)await c.wait([job.id],5000);
    assert.equal(job.status,'review',job.reason);assert.deepEqual(job.changedFiles,[]);
    const r=c.state.handoffs.find(e=>e.replyTo===q.id);
    assert.equal(r?.from,job.id);assert.equal(r.to,'main');assert(r.text.includes(marker)&&r.text.includes('contract.txt:1'),`Missing evidence in worker reply: ${r.text}`);
    await session.prompt(`The contract reviewer has finished. Use team_board action=inbox with questionId=${q.id} to retrieve the original question and answer. Respond only with the marker and its evidence reference. No other tools or tasks are needed.`);
    assert(calls.some(x=>x.name==='team_board'&&x.result.handoff?.entries?.some(e=>e.id===r.id)),'main must retrieve the actual persisted reply');
    assert(session.getLastAssistantText().includes(marker)&&session.getLastAssistantText().includes('contract.txt:1'));
    const mainModel=`${session.model.provider}/${session.model.id}`;
    assert.equal(mainModel,process.env.PI_MAIN_MODEL);assert.equal(job.model,process.env.PI_EXEC_MODEL);
    assert.notEqual(job.sessionId,session.sessionId);assert(c.state.parent.usage.total>0&&job.usage.total>0);
    console.log(JSON.stringify({scenario:'directed Q&A',mainModel,workerModel:job.model,task:job.id,question:q.id,answer:r.text,mainTokens:c.state.parent.usage.total,workerTokens:job.usage.total,status:job.status}));
    console.log('LIVE HANDOFF PASSED');
  }finally{clearTimeout(timer);off();pickup.resolve();}
}
