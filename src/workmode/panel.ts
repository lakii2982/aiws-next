import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

export interface PanelNode {
  history?: string[]; artifacts?: {ref:string;name:string;sha256:string}[]
  id:string; title:string; description?:string; agent:string; plannedAgent?:string; actualAgent?:string; updatedAt?:string; source:string; status:string; label?:string; protocol?:string; runId?:string; evidence?:string; output?:string; kind?:string
}
export interface PanelSnapshot {
  title:string; version:number; status:string; nodes:PanelNode[]; edges:{from:string;to:string;kind?:string;label?:string}[]
  history?:string[]; files?:{ref:string;name:string;sha256:string;delivered?:boolean}[]
}
export interface PanelControls {
  listAgents?:()=>Promise<{id:string;name:string;protocol:string;available:boolean;enabled:boolean}[]>
  setAgent?:(id:string,enabled:boolean)=>Promise<void>
  readFile?:(ref:string,hash:string)=>Promise<Buffer>
}
type View = {jid:string; snapshot:()=>PanelSnapshot|Promise<PanelSnapshot>; controls?:PanelControls}
const assets:Record<string,[string,string]>={'/':['live.html','text/html'], '/live.js':['live.js','text/javascript'],
  '/flow.js':['flow.js','text/javascript'],'/flow.css':['flow.css','text/css'],'/live.css':['live.css','text/css']}
const home=dirname(fileURLToPath(import.meta.url))
const assetsDir=[resolve(home,'../design/workspace-orchestration'),resolve(home,'../../design/workspace-orchestration')].find(path=>existsSync(resolve(path,'live.html')))
function out(res:ServerResponse,code:number,type:string,body:string|Buffer) {
  res.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"})
  res.end(body)
}
/** Serves a task-specific, authenticated flow graph on the loopback interface. */
export class WorkPanel {
  private server?:Server
  private listening?:Promise<string>
  private origin=''
  private readonly views=new Map<string,View>()
  private readonly keys=new Map<string,string>()
  async open(jid:string,snapshot:View['snapshot'],controls?:PanelControls) {
    if (!this.listening) {
      this.server=createServer((req,res)=>{void this.handle(req,res).catch(error=>out(res,400,'application/json',JSON.stringify({error:String(error instanceof Error?error.message:error)})))})
      const server=this.server
      this.listening=new Promise<string>((ok,fail)=>{
        server.once('error',fail)
        server.listen(0,'127.0.0.1',()=>{
          const addr=server.address()
          if (!addr || typeof addr==='string') return fail(new Error('任务图端口未就绪'))
          this.origin='http://127.0.0.1:'+addr.port
          server.unref(); ok(this.origin)
        })
      })
    }
    const origin=await this.listening
    // Tokens belong to a single graph and never enter link referrers or server access paths.
    let key=this.keys.get(jid)
    if (!key) {key=randomBytes(32).toString('base64url');this.keys.set(jid,key)}
    this.views.set(key,{jid,snapshot,controls})
    return origin+'/#'+key
  }
  close() {
    this.server?.close();this.server?.closeAllConnections();this.views.clear();this.keys.clear();this.listening=undefined
  }
  private async handle(req:IncomingMessage,res:ServerResponse) {
    if (req.headers.host!==this.origin.replace('http://','') || (req.headers.origin && req.headers.origin!==this.origin)) {
      out(res,403,'text/plain','禁止跨来源访问');return
    }
    const path=req.url||'/'
    const asset=Object.hasOwn(assets,path)?assets[path]:undefined
    if (req.method==='GET' && asset && assetsDir) {out(res,200,asset[1]+'; charset=utf-8',readFileSync(resolve(assetsDir,asset[0])));return}
    const auth=req.headers.authorization
    const view=auth?.startsWith('Bearer ')?this.views.get(auth.slice(7)):undefined
    if(!view) {out(res,403,'text/plain','请从本地主会话打开这项任务');return}
    if(req.method==='GET' && path==='/api/task') {out(res,200,'application/json',JSON.stringify({jid:view.jid,...await view.snapshot(),settings:Boolean(view.controls?.listAgents)}));return}
    if(req.method==='GET' && path==='/api/agents' && view.controls?.listAgents) {
      out(res,200,'application/json',JSON.stringify(await view.controls.listAgents()));return
    }
    if(req.method==='POST' && (path==='/api/agents'||path==='/api/file')) {
      if (!req.headers['content-type']?.startsWith('application/json')) {out(res,415,'text/plain','需要 JSON');return}
      const chunks:Buffer[]=[];let size=0
      for await(const part of req) {size+=part.length;if(size>16384){out(res,413,'text/plain','请求过大');return} chunks.push(part)}
      const body:unknown=JSON.parse(Buffer.concat(chunks).toString())
      if(path==='/api/agents' && view.controls?.setAgent) {
        const {id,enabled}=z.object({id:z.string().min(1).max(100),enabled:z.boolean()}).parse(body)
        await view.controls.setAgent(id,enabled);out(res,200,'application/json','{"ok":true}');return
      }
      if(path==='/api/file' && view.controls?.readFile) {
        const {ref,sha256}=z.object({ref:z.string(),sha256:z.string().regex(/^[0-9a-f]{64}$/)}).parse(body)
        const file=(await view.snapshot()).files?.find(f=>f.ref===ref && f.sha256===sha256)
        if(!file) {out(res,404,'text/plain','任务中没有此版本');return}
        out(res,200,'application/octet-stream',await view.controls.readFile(ref,sha256));return
      }
    }
    out(res,404,'text/plain','未找到')
  }
}
