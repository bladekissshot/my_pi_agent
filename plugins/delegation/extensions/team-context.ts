import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import { Type } from 'typebox';

const imageSuffix:Record<string,string>={'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif'};

// Use the running parent's active branch on every call. Historical tool calls are
// evidence, not calls to replay. Never serialize thinking blocks/provider metadata.
export function teamContext(getBranch:()=>any[],locations:()=>unknown,assetDir:string,vision:boolean){
  return {name:'team_context',label:'Parent conversation and live workspaces',
    description:'Read the lead agent\'s conversation and see the team. Without id: recent parent messages (before=oldest id pages back) plus the lead\'s workspace and every peer task (id, title, status, model, paths). With id: the original message text, tool calls, results and images (offset pages long text). The workspace is shared: read any file directly.',
    parameters:Type.Object({id:Type.Optional(Type.String()),before:Type.Optional(Type.String()),offset:Type.Optional(Type.Integer({minimum:0})),image:Type.Optional(Type.Integer({minimum:0}))}),
    async execute(_id:string,input:{id?:string,before?:string,offset?:number,image?:number}){
      const branch=getBranch(),edits=new Map(branch.filter(e=>e.type==='context_edit').map(e=>[e.targetId,e.replacement]));
      const entries=branch.flatMap(e=>{
        const m=e.type==='message'?e.message:e.type==='custom_message'?{role:'custom',content:e.content}:e.summary?{role:'summary',content:e.summary}:null;
        if(!m||m.role==='system'||edits.get(e.id)===null)return [];
        const c=edits.get(e.id)?.content??m.content;
        return [{id:e.id,role:m.role,tool:m.toolName,blocks:typeof c==='string'?[{type:'text',text:c}]:Array.isArray(c)?c:[]}];
      });
      const text=(s:string)=>({type:'text' as const,text:s});
      if(!input.id){
        const end=input.before?entries.findIndex(e=>e.id===input.before):entries.length;
        if(end<0)throw new Error('Unknown cursor on the active parent branch');
        const page=entries.slice(Math.max(0,end-16),end).map(({id,role,tool,blocks})=>({id,role,tool,preview:blocks.find((b:any)=>b.type==='text')?.text?.slice(0,240),images:blocks.filter((b:any)=>b.type==='image').length}));
        return {content:[text(JSON.stringify({locations:locations(),messages:page,before:end>16?page[0].id:undefined}))],details:{}};
      }
      const e=entries.find(v=>v.id===input.id);if(!e)throw new Error('Message is not on the active parent branch');
      const images=e.blocks.filter((b:any)=>b.type==='image');
      const body=e.blocks.flatMap((b:any)=>b.type==='text'?[b.text]:b.type==='toolCall'?[JSON.stringify({tool:b.name,arguments:b.arguments})]:[]).join('\n');
      const offset=input.offset??0,idx=input.image??0;
      const original=images[idx];let imagePath:string|undefined;
      if(original){
        const bytes=Buffer.from(original.data,'base64'),hash=createHash('sha256').update(bytes).digest('hex');
        fs.mkdirSync(assetDir,{recursive:true,mode:0o700});
        imagePath=path.join(assetDir,hash+'.'+(imageSuffix[original.mimeType]??'img'));
        try{fs.writeFileSync(imagePath,bytes,{flag:'wx',mode:0o600});}catch(error:any){if(error.code!=='EEXIST')throw error;}
      }
      const meta={id:e.id,role:e.role,tool:e.tool,images:images.length,imagePath,nextOffset:offset+16000<body.length?offset+16000:undefined};
      return {content:[text(JSON.stringify(meta)+'\n'+body.slice(offset,offset+16000)),...(original&&vision?[{type:'image' as const,mimeType:original.mimeType,data:original.data}]:[])],details:meta};
    }};
}
