import * as vscode from 'vscode';
import * as path from 'node:path';
import { buildProjectIndex, ProjectWatcher, withIndexLock } from '../core/build';
import { GraphCache } from '../storage/cache';
import { evictProjectAstCache } from '../storage/index';
import { Feature, McpEndpoint, ProjectLifecycle } from './lifecycle';
import { stateName } from './project-preferences';

const markerPaths = ['.tools','.graphify','.tools/.graphify',
    ...(['watch','mcp'] as const).flatMap(f=>['.graphify/'+stateName(f),'.tools/.graphify/'+stateName(f)])];

export type MakeMcp = (root:string,signal:AbortSignal)=>Promise<McpEndpoint<vscode.McpServerDefinition>>;
export class WorkspaceManager {
    private readonly lifecycle:ProjectLifecycle<vscode.McpServerDefinition>;
    private readonly watchers=new Map<string,ProjectWatcher>();
    private readonly building=new Set<string>();
    private readonly manualBusy=new Set<string>();
    private readonly monitors=new Map<string,vscode.Disposable[]>();
    private readonly subscriptions:vscode.Disposable[]=[];
    private readonly summaries=new Map<string,string>();
    private disposed=false;
    constructor(private context:vscode.ExtensionContext, private bar:vscode.StatusBarItem,
        makeMcp:MakeMcp, private changed:()=>void,private output:vscode.OutputChannel) {
        this.lifecycle=new ProjectLifecycle({
            watch:root=>this.watch(root),mcp:makeMcp,
            changed:()=>{this.updateStatus();this.changed();},
            warning:msg=>{this.output.appendLine(msg);void vscode.window.showWarningMessage('Graph MCP: '+msg);}
        });
    }
    private folders(){return (vscode.env?.remoteName?[]:(vscode.workspace.workspaceFolders??[])).filter(f=>f.uri.scheme==='file');}
    public initialize(){
        const refresh=()=>this.refresh();
        const notify=(uri:vscode.Uri)=>{if(!vscode.workspace.isTrusted||uri.scheme!=='file')return;
            for(const w of this.watchers.values())w.notifyFileChanged(uri.fsPath);
        };
        this.subscriptions.push(
            vscode.workspace.onDidGrantWorkspaceTrust(refresh),vscode.workspace.onDidChangeWorkspaceFolders(refresh),
            vscode.window.onDidChangeActiveTextEditor(()=>this.updateStatus()),
            vscode.window.onDidChangeWindowState(e=>{if(e.focused)this.refresh();}),

            vscode.workspace.onDidSaveTextDocument(d=>notify(d.uri)),vscode.workspace.onDidCreateFiles(e=>e.files.forEach(notify)),
            vscode.workspace.onDidDeleteFiles(e=>e.files.forEach(notify)),vscode.workspace.onDidRenameFiles(e=>e.files.forEach(f=>{notify(f.oldUri);notify(f.newUri);}))
        );
        this.refresh();
    }
    private refresh(){
        if(this.disposed)return;
        const folders=vscode.workspace.isTrusted?this.folders():[];
        for(const [root,subs] of this.monitors)if(!folders.some(f=>f.uri.fsPath===root)){
            subs.forEach(d=>d.dispose());this.monitors.delete(root);this.summaries.delete(root);
            evictProjectAstCache(root);
        }
        for(const f of folders)if(!this.monitors.has(f.uri.fsPath)){
            // Watch exact relative paths separately. Parent creation/deletion
            // also catches an entire marker moved in with state files inside.
            const change=()=>this.refresh(), resources:vscode.Disposable[]=[];
            for(const pattern of markerPaths){
                const mon=vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(f,pattern));
                resources.push(mon,mon.onDidCreate(change),mon.onDidDelete(change),mon.onDidChange(change));
            }
            this.monitors.set(f.uri.fsPath,resources);
        }
        this.lifecycle.sync(folders.map(f=>f.uri.fsPath),vscode.workspace.isTrusted);
    }
    private active(){
        const uri=vscode.window.activeTextEditor?.document.uri;
        const active=uri && vscode.workspace.getWorkspaceFolder(uri);
        return active?.uri.scheme==='file'&&this.folders().some(f=>f.uri.fsPath===active.uri.fsPath)?active:undefined;
    }
    private async selectRoot(explicitChoice=false){
        const fs=this.folders();
        if(!vscode.workspace.isTrusted||!fs.length)throw Error('신뢰한 로컬 프로젝트 폴더를 먼저 여세요.');
        const folder=(explicitChoice?undefined:this.active())??(fs.length===1?fs[0]:(await vscode.window.showQuickPick(fs.map(f=>({
            label:f.name,description:f.uri.fsPath,detail:'Watch '+this.view(f.uri.fsPath,'watch')+' · MCP '+this.view(f.uri.fsPath,'mcp'),folder:f
        })),{placeHolder:'프로젝트 선택'}))?.folder);
        if(folder)this.requireRoot(folder.uri.fsPath);
        return folder?.uri.fsPath;
    }
    private requireRoot(root:string){
        if(this.disposed||!vscode.workspace.isTrusted||!this.folders().some(f=>f.uri.fsPath===root))throw Error('선택한 로컬 프로젝트가 더 이상 열려 있지 않습니다.');
    }
    private watch(root:string){
        const valid=()=>!this.disposed&&this.watchers.get(root)===w;
        const w=new ProjectWatcher(root,this.context.extensionPath,{
            allowExternalOnly:true,
            onRebuildStart:()=>{if(valid()){this.building.add(root);this.updateStatus();}},
            onRebuildDone:r=>{if(valid()){this.building.delete(root);this.summaries.set(root,r.parseErrorFiles.length?'구문 경고':'준비');this.updateStatus();}},
            onRebuildError:e=>{if(valid()){this.building.delete(root);this.output.appendLine(root+': '+String(e));this.updateStatus();}},
            onWatchError:e=>{if(valid()){this.output.appendLine(root+' (파일 감시 제한): '+String(e));this.updateStatus();}}
        });
        this.watchers.set(root,w);
        w.start();
        return {dispose:()=>{this.watchers.delete(root);this.building.delete(root);w.stop();}};
    }
    public definitions(){return !this.disposed&&vscode.workspace.isTrusted?this.lifecycle.definitions(this.folders().map(f=>f.uri.fsPath)):[];}
    public async setFeature(f:Feature,on?:boolean){
        try{this.refresh();const root=await this.selectRoot(true);if(!root)return;this.requireRoot(root);this.refresh();
            const state=this.lifecycle.status(root,f);
            this.lifecycle.set(root,f,on??(state==='off'||state==='error'));
        }catch(e){void vscode.window.showErrorMessage('Graph MCP: '+String(e));}
    }
    public async buildIndex(){await this.indexOp(false);}
    public async clearCache(){await this.indexOp(true);}
    private async indexOp(clear:boolean){
        let root:string|undefined,locked=false;
        try{root=await this.selectRoot();if(!root)return;this.requireRoot(root);
            if(this.manualBusy.has(root)||this.building.has(root))throw Error('이미 그래프를 생성 중입니다.');
            this.manualBusy.add(root);locked=true;this.updateStatus();
            if(clear){
                const cache=new GraphCache(root); const answer=await vscode.window.showWarningMessage('캐시를 초기화합니다: '+cache.getCachePath(),{modal:true},'초기화');
                if(answer!=='초기화')return;this.requireRoot(root);this.watchers.get(root)?.cancelPending();
                await withIndexLock(root,()=>cache.clear());this.summaries.set(root,'초기화');
            }else{
                const selected=root;this.watchers.get(root)?.cancelPending();
                const r=await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:'Graph MCP: '+path.basename(root)},()=>{this.requireRoot(selected);return buildProjectIndex(selected,this.context.extensionPath);});
                this.summaries.set(root,r.parseErrorFiles.length?'구문 경고':'준비');
                const msg='Graph MCP: '+r.filesIndexed+'개 파일, '+r.symbolsCount+'개 심볼, 건너뜀 '+r.filesSkipped+'개, 구문 경고 '+r.parseErrorFiles.length+'개.';
                if(r.parseErrorFiles.length)void vscode.window.showWarningMessage(msg);else void vscode.window.showInformationMessage(msg);
            }
        }catch(e){void vscode.window.showErrorMessage('Graph MCP: '+String(e));}
        finally{if(root&&locked){this.manualBusy.delete(root);this.refresh();}}
    }
    public async manage(f:Feature){
        try{this.refresh();const root=await this.selectRoot(true);if(!root)return;this.requireRoot(root);this.refresh();
            const intent=this.lifecycle.intent(root,f);
            const label=intent==='project'?'끄기 · 다음에도 끈 상태 유지':intent==='unsaved-stop'?'끄기 · 중지 설정 저장 다시 시도':'끄기 · 현재 창';
            const list=[{label:'켜기',on:true},{label,on:false}];
            const item=await vscode.window.showQuickPick(list,{placeHolder:path.basename(root)+' · '+f.toUpperCase()+' ('+this.view(root,f)+')'});
            if(item){this.requireRoot(root);this.lifecycle.set(root,f,item.on);}
        }catch(e){void vscode.window.showErrorMessage('Graph MCP: '+String(e));}
    }
    public view(root:string,f:Feature){
        const names={off:'OFF',running:'ON',listening:'실행 중 (로컬)',available:'정의 제공',starting:'시작 중',error:'오류'};
        let value=names[this.lifecycle.status(root,f)], intent=this.lifecycle.intent(root,f);
        if(f==='watch'&&this.lifecycle.status(root,'watch')==='running'&&this.watchers.get(root)?.getMode()==='external-only'){
            value='제한 감시 (편집기 이벤트)';
        }
        if(intent==='unsaved-stop')return value+' (저장 실패 · 현재 창만)';
        if(intent==='session'&&value!=='OFF')return value+' (현재 창)';
        return value;
    }
    private updateStatus(){
        if(this.disposed)return;
        const folders=this.folders(), root=(this.active()??(folders.length===1?folders[0]:undefined))?.uri.fsPath;
        if(!vscode.workspace.isTrusted)this.bar.text='$(lock) Graph: 신뢰 필요';
        else if(root)this.bar.text='$(type-hierarchy) Graph: '+(this.building.has(root)||this.manualBusy.has(root)?'생성 중 · ':'')+'Watch '+this.view(root,'watch')+' · MCP '+this.view(root,'mcp');
        else {
            const watch=folders.filter(f=>this.lifecycle.status(f.uri.fsPath,'watch')==='running').length;
            const mcp=folders.filter(f=>this.lifecycle.status(f.uri.fsPath,'mcp')==='listening').length;
            this.bar.text='$(type-hierarchy) Graph: '+(folders.length?`Watch ${watch}/${folders.length} · MCP 실행 ${mcp}/${folders.length}`:'폴더 없음');
        }
        this.bar.tooltip=folders.map(f=>f.uri.fsPath+': Watch '+this.view(f.uri.fsPath,'watch')+' / MCP '+this.view(f.uri.fsPath,'mcp')+(this.summaries.has(f.uri.fsPath)?' / '+this.summaries.get(f.uri.fsPath):'')).join('\n')||'Graph MCP';
        this.bar.accessibilityInformation={label:this.bar.text};
        this.bar.show();
    }
    public dispose(){if(this.disposed)return;this.disposed=true;this.lifecycle.dispose();
        this.subscriptions.forEach(d=>d.dispose());for(const [root,subs] of this.monitors){subs.forEach(d=>d.dispose());evictProjectAstCache(root);}this.monitors.clear();}
}
