import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { GraphMcpServer } from '../mcp/server';

export interface LocalGraphService { readonly url: string; readonly authorization: string; dispose(): Promise<void>; }

const MAX_BODY=64 * 1024;
function deny(res: ServerResponse, status: number): void {
    res.writeHead(status, { 'Cache-Control': 'no-store', Connection:'close' }).end();
}
function validateCachePaths(root: string): void {
    for (const p of ['.tools','.tools/.graphify','.tools/.graphify/graph-cache.json','.mcp','.mcp/graph-cache.json']) {
        try { if (lstatSync(join(root,p)).isSymbolicLink()) throw new Error('Linked graph storage is not supported.'); }
        catch(e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
}
/** Per trusted, marked workspace. Credentials and ephemeral port exist only in this host process. */
export async function openLocalGraphService(workspaceRoot:string):Promise<LocalGraphService> {
    const root=realpathSync(workspaceRoot); validateCachePaths(root);
    const authorization='Bearer '+randomBytes(32).toString('hex');
    const loopback='127.0.0.1', route='/mcp/'+randomUUID(); // non-secret definition generation, distinct even if a port is recycled
    let address='',closing=false,disposePromise:Promise<void>|undefined;
    const active = new Set<GraphMcpServer>();
    const graphOwner=new GraphMcpServer(root,true);
    const server=createServer({headersTimeout:8_000,requestTimeout:10_000,maxHeaderSize:8192},(req,res)=>{
        void dispatch(req,res).catch(()=>{ if (!res.headersSent && !res.destroyed) deny(res,500); else res.destroy(); });
    });
    server.maxConnections=16;server.keepAliveTimeout=1500;server.setTimeout(15_000,socket=>socket.destroy());
    async function dispatch(req:IncomingMessage,res:ServerResponse):Promise<void> {
        if(closing) return deny(res,503);
        if(req.headers.host!==address || (req.headers.origin!==undefined && req.headers.origin!=='http://'+address)) return deny(res,403);
        if(req.headers.authorization!==authorization) return deny(res,401);
        if(req.url!==route) return deny(res,404);
        if(req.method!=='POST') { res.setHeader('Allow','POST'); return deny(res,405); }
        if(!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type']))) return deny(res,415);
        if(Number(req.headers['content-length'])>MAX_BODY) return deny(res,413);
        if(active.size>=8) return deny(res,429);
        let n=0;const chunks:Buffer[]=[];
        for await(const chunk of req) {
            const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk); n+=buf.length;
            if(n>MAX_BODY) return deny(res,413);
            chunks.push(buf);
        }
        let body: unknown;
        try { body=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return deny(res,400); }
        if(closing || res.destroyed) return deny(res,503);
        if(active.size>=8) return deny(res,429);
        validateCachePaths(root);
        const graph=graphOwner.localRequest();
        const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
        active.add(graph);
        try {
            await graph.connect(transport);await transport.handleRequest(req,res,body);
        } finally { await graph.close().catch(()=>{}); active.delete(graph); }
    }
    await new Promise<void>((resolve,reject)=>{
        server.once('error',reject);server.listen({port:0,host:loopback,exclusive:true},()=>{
            server.removeListener('error',reject); const a=server.address();
            if(!a || typeof a==='string'){server.close();reject(new Error('Missing loopback port'));return;}
            address=loopback+':'+a.port;resolve();
        });
    });
    return {url:'http://'+address+route,authorization,dispose(){
        if(disposePromise) return disposePromise;
        closing=true;
        disposePromise=new Promise<void>(resolve=>{
            server.close(()=>resolve());server.closeAllConnections();
            for(const g of active) void g.close().catch(()=>{});
        });
        return disposePromise;
    }};
}
