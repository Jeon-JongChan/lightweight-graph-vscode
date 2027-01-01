import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { GraphMcpServerProvider } from './mcp-provider';
import { openLocalGraphService } from './local-service';
import { WorkspaceManager, MakeMcp } from './workspace';
import { APP_VERSION } from '../common/config';

/** 그래프 생성과 실시간 감시(Watch), MCP 관리를 상태표시줄에 등록한다. */
export function activate(context: vscode.ExtensionContext): void {
    const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBar.command = 'graph-mcp.quickActions';
    statusBar.tooltip = '프로젝트 그래프 생성 / 실시간 감시(Watch) / MCP 서버 시작·중지 / Antigravity·Codex 연결 / Llama Agent';
    statusBar.accessibilityInformation = { label: 'Graph MCP 빠른 실행' };
    context.subscriptions.push(statusBar);
    const output=vscode.window.createOutputChannel('Graph MCP');
    // A listening local server is not a connected VS Code client. Never start a private host command.
    const makeMcp:MakeMcp=async (root,signal)=>{
        if(!registered || !vscode.McpHttpServerDefinition)throw Error('VS Code의 MCP 공급자를 사용할 수 없습니다.');
        if(signal.aborted || !vscode.workspace.isTrusted || vscode.env?.remoteName)throw Error('승인된 로컬 작업 폴더가 아닙니다.');
        const service=await openLocalGraphService(root);
        try {
            if(signal.aborted || !vscode.workspace.isTrusted)throw Error('프로젝트의 MCP 시작이 취소됐습니다.');
            const definition=new vscode.McpHttpServerDefinition('Lightweight Graph MCP · '+root,
                vscode.Uri.parse(service.url),{Authorization:service.authorization},APP_VERSION);
            return {definition,status:'listening',dispose(){void service.dispose();}};
        } catch(error){await service.dispose();throw error;}
    };
    let registered=false;
    const manager:WorkspaceManager = new WorkspaceManager(context,statusBar,makeMcp,()=>provider.refresh(),output);
    const provider:GraphMcpServerProvider = new GraphMcpServerProvider(()=>manager.definitions());
    context.subscriptions.push(manager,provider,output);
    try {
        if(vscode.lm?.registerMcpServerDefinitionProvider){
            context.subscriptions.push(vscode.lm.registerMcpServerDefinitionProvider('lightweight-graph-mcp',provider));
            registered=true;
        }
    }catch(e){output.appendLine(String(e));}
    manager.initialize();
    context.subscriptions.push(
        vscode.commands.registerCommand('graph-mcp.buildIndex', () => manager.buildIndex()),
        // 완성 후 교체하므로 재생성 전에 기존 캐시를 지울 필요가 없다.
        vscode.commands.registerCommand('graph-mcp.rebuildIndex', () => manager.buildIndex()),
        vscode.commands.registerCommand('graph-mcp.toggleWatch', () => manager.setFeature('watch')),
        vscode.commands.registerCommand('graph-mcp.clearCache', () => manager.clearCache()),
        vscode.commands.registerCommand('graph-mcp.showStatus', () =>
            vscode.window.showInformationMessage(`Graph MCP 색인 상태: ${statusBar.text}`)),
        vscode.commands.registerCommand('graph-mcp.openLogs', () => output.show()),
        vscode.commands.registerCommand('graph-mcp.manageMcp', () => manager.manage('mcp')),
        vscode.commands.registerCommand('graph-mcp.manageWatch', () => manager.manage('watch')),
        vscode.commands.registerCommand('graph-mcp.startWatch', () => manager.setFeature('watch',true)),
        vscode.commands.registerCommand('graph-mcp.stopWatch', () => manager.setFeature('watch',false)),
        vscode.commands.registerCommand('graph-mcp.startMcp', () => manager.setFeature('mcp',true)),
        vscode.commands.registerCommand('graph-mcp.stopMcp', () => manager.setFeature('mcp',false)),
        vscode.commands.registerCommand('graph-mcp.setupAgents', async () => {
            try {
                if(!vscode.workspace.isTrusted)throw Error('신뢰한 작업 영역에서만 전역 연결을 설정할 수 있습니다.');
                const scriptPath = path.join(context.extensionPath, 'resources', 'config-graph-mcp.ps1');
                await new Promise<void>((resolve, reject) => {
                    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Action', 'Setup', '-NodePath', process.execPath],
                        { windowsHide: true, encoding: 'utf8' },
                        (err, _stdout, stderr) => err ? reject(new Error(stderr?.trim() || err.message)) : resolve());
                });
                vscode.window.showInformationMessage('Graph MCP: 현재 설치 경로로 전역 MCP 서버 및 스킬을 갱신했습니다. 연결된 클라이언트에서 MCP 서버를 다시 시작하세요.');
            } catch (error) {
                vscode.window.showErrorMessage(`Graph MCP: 전역 MCP 연결 실패. ${error}`);
            }
        }),
        vscode.commands.registerCommand('graph-mcp.quickActions', async () => {
            const selected = await vscode.window.showQuickPick([
                { label: '$(type-hierarchy) 현재 프로젝트 그래프 생성·갱신', command: 'graph-mcp.buildIndex' },
                { label: '$(server) MCP 켜기·끄기', description: '프로젝트별 서버 제공 설정', command: 'graph-mcp.manageMcp' },
                { label: '$(eye) Watch 켜기·끄기', description:'프로젝트별 실시간 감시 설정', command:'graph-mcp.manageWatch' },
                { label: '$(comment-discussion) Llama Agent 열기', command: 'extension.showLlamaWebview' },
                { label: '$(plug) Antigravity · Codex 전역 MCP/스킬 연결', description: '언제든 바로 쓸 수 있도록 전역 설정 자동 등록', command: 'graph-mcp.setupAgents' }
            ], { placeHolder: 'Graph MCP 빠른 실행' });
            if (!selected) return;
            try {
                if (selected.command === 'extension.showLlamaWebview' &&
                    !vscode.extensions.getExtension('ggml-org.llama-vscode')) {
                    throw new Error('llama.vscode 확장을 먼저 설치하세요.');
                }
                await vscode.commands.executeCommand(selected.command);
            } catch (error) { vscode.window.showErrorMessage(`Graph MCP: 실행 실패. ${error}`); }
        })
    );
}
/** 구독한 자원은 VS Code가 자동으로 정리한다. */
export function deactivate(): void {}
