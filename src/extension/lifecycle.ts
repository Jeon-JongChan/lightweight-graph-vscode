import { inspectProject, setAutoStart, ProjectPolicy } from './project-preferences';

/** Only trusted, local workspace folder paths may be passed to sync. */
export type Feature = 'watch' | 'mcp';
export type FeatureIntent = 'project' | 'session' | 'unsaved-stop' | 'unknown';
export type FeatureStatus = 'off' | 'starting' | 'running' | 'available' | 'listening' | 'error';
interface Handle { dispose(): void }
export interface McpEndpoint<T> extends Handle { definition: T; status: 'available' | 'listening' }
interface Hooks<T> {
    watch(root: string): Handle;
    mcp(root: string, signal: AbortSignal): Promise<McpEndpoint<T>>;
    changed(): void;
    warning(message: string): void;
}
type State<T> = {
    markers: string[]; enabled: Record<Feature,boolean>; status: Record<Feature,FeatureStatus>;
    manual: Partial<Record<Feature,boolean>>; unsavedStop: Partial<Record<Feature,boolean>>; invalid: boolean; warning?: string;
    watcher?: Handle; endpoint?: McpEndpoint<T>; request?: AbortController;
};
const features = ['watch', 'mcp'] as const;
export class ProjectLifecycle<T> {
    private states=new Map<string,State<T>>();
    private disposed=false;
    constructor(private hooks: Hooks<T>) {}
    public sync(roots: string[], trusted: boolean): void {
        if(this.disposed)return;
        const current=new Set(trusted?roots:[]);
        for(const [root,s] of this.states) if(!current.has(root)){
            this.states.delete(root);this.stop(s,'watch');this.stop(s,'mcp');
        }
        for(const root of current){
            let s=this.states.get(root);
            if(!s){s={markers:[],enabled:{watch:false,mcp:false},status:{watch:'off',mcp:'off'},manual:{},unsavedStop:{},invalid:false};this.states.set(root,s);}
            this.refresh(root,s);
        }
        this.hooks.changed();
    }
    private refresh(root: string,s: State<T>) {
        try{
            const policy=inspectProject(root,true);
            s.markers=policy.marker?[policy.marker]:[];
            if(policy.kind==='unsafe')throw Error(policy.watch.warning || '그래프 폴더 형식을 확인하세요.');
            // Session intent only belongs to an unmarked project. Never let it
            // shadow a newly created marker or another window's disk choice.
            if(policy.kind==='marked')s.manual={};
            s.invalid=false;const warnings:string[]=[];
            for(const f of features){
                if(policy[f].warning){this.stop(s,f);s.status[f]='error';warnings.push(policy[f].warning!);continue;}
                const enabled=this.wants(s,policy,f);
                this.transition(root,s,f,enabled);
            }
            const warning=warnings.join('; ')||undefined;
            if(warning && s.warning!==warning)this.hooks.warning(root+': '+warning);
            s.warning=warning;
        }catch(e){
            s.invalid=true;
            for(const f of features){this.stop(s,f);s.status[f]='error';}
            const message=String(e);
            if(s.warning!==message){s.warning=message;this.hooks.warning(root+': '+message);}
        }
    }
    private wants(s:State<T>,policy:ProjectPolicy,f:Feature):boolean {
        if (s.unsavedStop[f] || policy[f].warning) return false;
        return policy.kind==='marked' ? policy[f].auto :
            policy.kind==='unmarked' && s.manual[f]===true;
    }
    private transition(root:string,s:State<T>,f:Feature,enable:boolean) {
        if(!enable){this.stop(s,f);return;}
        // A failed start is not a manual opt-out. Do not continuously retry on every file event.
        if(s.enabled[f])return;
        s.enabled[f]=true;
        if(f==='watch'){
            try{s.watcher=this.hooks.watch(root);s.status.watch='running';}
            catch(e){s.status.watch='error';this.hooks.warning(root+': '+String(e));}
            return;
        }
        const request=new AbortController();s.request=request;s.status.mcp='starting';
        void Promise.resolve().then(()=>{
            if(request.signal.aborted)return undefined;
            return this.hooks.mcp(root,request.signal);
        }).then(endpoint=>{
            if(!endpoint)return;
            if(request.signal.aborted){endpoint.dispose();return;}
            // A policy update can land before the filesystem event; do not
            // publish or keep a stale instance started under the old intent.
            if(!this.wants(s,inspectProject(root,true),'mcp')){
                endpoint.dispose();this.refresh(root,s);this.hooks.changed();return;
            }
            s.endpoint=endpoint;s.status.mcp=endpoint.status;this.hooks.changed();
        }).catch(e=>{
            if(!request.signal.aborted){s.status.mcp='error';this.hooks.warning(root+': '+String(e));this.hooks.changed();}
        });
    }
    private stop(s:State<T>,f:Feature) {
        s.enabled[f]=false;s.status[f]='off';
        if(f==='watch'){s.watcher?.dispose();s.watcher=undefined;}
        else{s.request?.abort();s.request=undefined;s.endpoint?.dispose();s.endpoint=undefined;}
    }
    /** Only called by an explicit UI action. Teardown, startup and failed starts never write. */
    public set(root: string, f: Feature, on: boolean): void {
        const s=this.states.get(root);
        if(!s || this.disposed)throw new Error('열려 있는 신뢰한 로컬 폴더를 선택하세요.');
        try {
            const policy=inspectProject(root,true);
            if(policy.kind==='unsafe' || policy[f].warning)throw Error(policy[f].warning || '잘못된 그래프 설정');
            if(policy.kind==='marked'){setAutoStart(root,true,f,on);delete s.manual[f];}
            else {s.manual[f]=on;}
            delete s.unsavedStop[f];
            if(on && s.status[f]==='error')this.stop(s,f);
            this.refresh(root,s);
            if(on && s.invalid)throw new Error('그래프 폴더 설정을 확인하세요.');
        }catch(e){
            // A failed save must not keep a service running after the user clicked Stop.
            if(!on){s.unsavedStop[f]=true;delete s.manual[f];this.stop(s,f);}
            throw e;
        }finally{this.hooks.changed();}
    }
    public status(root:string,f:Feature):FeatureStatus{return this.states.get(root)?.status[f]??'off';}
    public intent(root:string,f:Feature):FeatureIntent {
        const s=this.states.get(root);
        if(!s || s.invalid)return 'unknown';
        if(s.unsavedStop[f])return 'unsaved-stop';
        return s.markers.length?'project':'session';
    }
    /** Current membership and current disk intent are checked on demand as well
     * as on file notifications. This prevents stale provider resolutions. */
    public definitions(roots?: readonly string[]):T[]{
        return [...this.states.entries()].flatMap(([root,s])=>
            s.endpoint&&(!roots||roots.includes(root))&&this.wants(s,inspectProject(root,true),'mcp')?[s.endpoint.definition]:[]);
    }
    public dispose(){if(this.disposed)return;this.sync([],false);this.disposed=true;}
}
