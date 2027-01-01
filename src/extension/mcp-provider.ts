import * as vscode from 'vscode';
/** Only definitions of currently enabled, trusted local roots are published. */
export class GraphMcpServerProvider implements vscode.McpServerDefinitionProvider {
    private changed=new vscode.EventEmitter<void>();
    public readonly onDidChangeMcpServerDefinitions=this.changed.event;
    constructor(private get:()=>vscode.McpServerDefinition[]){}
    public refresh(){this.changed.fire();}
    public provideMcpServerDefinitions(){
        if(!vscode.workspace.isTrusted)return [];
        // Discovery can be cached by a host. Supply the ephemeral credential only during resolution.
        return this.get().map(d=>d instanceof vscode.McpHttpServerDefinition
            ?new vscode.McpHttpServerDefinition(d.label,d.uri,{},d.version):d);
    }
    public resolveMcpServerDefinition(server:vscode.McpServerDefinition, token?:vscode.CancellationToken){
        // The API may deserialize a fresh object; always return our current definition, never incoming commands/headers.
        if(token?.isCancellationRequested || !vscode.workspace.isTrusted)return undefined;
        return this.get().find(d=>d.label===server.label && (!(d instanceof vscode.McpHttpServerDefinition) || (server instanceof vscode.McpHttpServerDefinition && d.uri.toString()===server.uri.toString())));
    }
    public dispose(){this.changed.dispose();}
}
