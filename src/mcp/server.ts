import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GraphTools } from "./tools";
import { portableId } from '../storage/export';
import * as fs from 'fs';
import * as path from 'path';
import { GraphWorkspaceStore } from '../storage/cache';
import { GraphData } from '../common/types';
import { buildProjectIndex, ProjectWatcher } from '../core/build';
import { APP_VERSION, DEFAULT_MAX_CHARS } from '../common/config';
import languages from '../common/languages.json';
import { EXTRACTION_VERSION, filterGraphSources, SourcePolicy } from '../core/source-policy';

/** 지원 언어 및 확장자 목록을 모듈 로드 시 1회만 계산해 상태 응답마다 재할당하지 않는다. */
const SUPPORTED_LANGUAGES = Object.keys(languages);
const SUPPORTED_EXTENSIONS = [...new Set(Object.values(languages).flatMap(config => config.extensions))];

/** AI 컨텍스트 예산을 초과할 때 유효한 JSON 구조와 절삭 메타데이터를 유지하며 응답 크기를 제한한다. */
export function formatBoundedJson(data: unknown, maxChars: number = DEFAULT_MAX_CHARS): string {
    const budget = Math.max(512, Math.floor(maxChars));
    const full = JSON.stringify(data, null, 2);
    if (full.length <= budget) return full;

    if (Array.isArray(data)) {
        let low = 0;
        let high = data.length;
        let best = '';
        while (low <= high) {
            const mid = (low + high) >> 1;
            const candidate = JSON.stringify({
                items: data.slice(0, mid),
                totalCount: data.length,
                returnedCount: mid,
                truncated: true,
                maxChars: budget,
                hint: 'path_prefix, exclude_paths, limit 또는 max_chars 인수로 범위를 좁혀 조회하세요.'
            }, null, 2);
            if (candidate.length <= budget) {
                best = candidate;
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }
        return best || JSON.stringify({
            items: [],
            totalCount: data.length,
            returnedCount: 0,
            truncated: true,
            maxChars: budget
        }, null, 2);
    }

    if (data && typeof data === 'object') {
        const clone: Record<string, unknown> = { ...(data as Record<string, unknown>) };
        const arrayKeys = ['nodes', 'links', 'communities', 'members', 'cycles', 'subprojects', 'crossProjectLinks', 'topGodNodes', 'results']
            .filter(k => Array.isArray(clone[k]));

        if (arrayKeys.length > 0) {
            const originals = new Map<string, unknown[]>(arrayKeys.map(k => [k, clone[k] as unknown[]]));
            let factor = 0.5;
            while (factor >= 0.01) {
                for (const k of arrayKeys) {
                    const arr = originals.get(k)!;
                    clone[k] = arr.slice(0, Math.max(1, Math.floor(arr.length * factor)));
                }
                clone.truncated = true;
                clone.maxChars = budget;
                clone.hint = 'path_prefix, exclude_paths 또는 max_nodes 인수로 범위를 좁히세요.';
                const candidate = JSON.stringify(clone, null, 2);
                if (candidate.length <= budget) return candidate;
                factor *= 0.5;
            }
            for (const k of arrayKeys) clone[k] = [];
            const emptyCandidate = JSON.stringify(clone, null, 2);
            if (emptyCandidate.length <= budget) return emptyCandidate;
        }
    }

    return JSON.stringify({
        truncated: true,
        maxChars: budget,
        preview: full.slice(0, Math.max(128, budget - 160)),
        hint: '응답이 max_chars 예산을 초과해 요약되었습니다. path_prefix로 범위를 좁히세요.'
    }, null, 2);
}

/** 단일 요청에서 격리하여 사용하는 프로젝트 그래프 스냅샷과 조회 도구 묶음이다. */
export interface LoadedProjectContext {
    root: string;
    store: GraphWorkspaceStore;
    graphData: GraphData;
    indexBuilt: boolean;
    sourcePolicy: SourcePolicy;
    tools: GraphTools;
}

/** 프로젝트 루트별 불변 캐시 메타데이터와 재사용 가능한 조회 도구를 보관한다. */
interface CachedProjectEntry {
    filePath: string;
    mtimeMs: number;
    ctimeMs: number;
    dev: number;
    ino: number;
    size: number;
    graphData: GraphData;
    indexBuilt: boolean;
    sourcePolicy: SourcePolicy;
    tools: GraphTools;
}

const MAX_CACHED_PROJECTS = 16;

/** 다중 프로젝트 경로(project_path)와 전역·작업영역 실행을 모두 지원하는 그래프 MCP 서버이다. */
export class GraphMcpServer {
    private server: McpServer;
    private projectCache = new Map<string, CachedProjectEntry>();

    /** 기본 작업 영역 루트를 설정하고 MCP 도구를 등록한다. */
    constructor(private readonly workspaceRoot: string, private readonly fixedRoot = false, private readonly graphOwner?: GraphMcpServer) {
        this.server = new McpServer({
            name: "Lightweight Graph MCP",
            version: APP_VERSION
        });
        this.registerTools();
    }

    /** 무상태 HTTP 전송마다 독립 프로토콜 상태를 쓰되 동일 고정 루트의 불변 그래프를 공유한다. */
    public localRequest(): GraphMcpServer {
        if (!this.fixedRoot || this.graphOwner) throw new Error('A bound workspace is required.');
        return new GraphMcpServer(this.workspaceRoot, true, this);
    }

    /** 요청별 project_path 또는 기본 작업 영역 루트를 검증하여 실제 경로로 반환한다. */
    private resolveTargetRoot(projectPath?: string): string {
        const target = projectPath ? path.resolve(projectPath) : this.workspaceRoot;
        if (this.fixedRoot && target !== this.workspaceRoot) throw new Error("This server only serves its own workspace.");
        if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
            throw new Error(`유효한 프로젝트 디렉터리 경로가 아닙니다: ${target}`);
        }
        const resolved = fs.realpathSync(target);
        if (this.fixedRoot && resolved !== this.workspaceRoot) throw new Error("This server only serves its own workspace.");
        return resolved;
    }

    /** 프로젝트 루트별 캐시 항목을 LRU 순서로 저장하고 상한을 유지한다. */
    private rememberProjectCache(root: string, entry: CachedProjectEntry): void {
        this.projectCache.delete(root);
        this.projectCache.set(root, entry);
        while (this.projectCache.size > MAX_CACHED_PROJECTS) {
            const oldestKey = this.projectCache.keys().next().value;
            if (oldestKey === undefined) break;
            this.projectCache.delete(oldestKey);
        }
    }

    /** 대상 프로젝트의 캐시가 변경되었을 때만 다시 읽어 요청 전용 스냅샷으로 반환한다. */
    public async reloadIndexIfNeeded(projectPath?: string, forceReload = false): Promise<LoadedProjectContext> {
        if (this.graphOwner) {
            return this.graphOwner.reloadIndexIfNeeded(projectPath, forceReload);
        }
        const root = this.resolveTargetRoot(projectPath);
        const store = new GraphWorkspaceStore(root);
        const activeFile = store.getActiveCacheFile();

        if (activeFile) {
            const stat = fs.statSync(activeFile);
            const cached = !forceReload ? this.projectCache.get(root) : undefined;
            if (
                cached &&
                cached.filePath === activeFile &&
                cached.mtimeMs === stat.mtimeMs &&
                cached.ctimeMs === stat.ctimeMs &&
                cached.dev === stat.dev &&
                cached.ino === stat.ino &&
                cached.size === stat.size &&
                cached.sourcePolicy.isCurrent()
            ) {
                this.rememberProjectCache(root, cached);
                return {
                    root,
                    store,
                    graphData: cached.graphData,
                    indexBuilt: cached.indexBuilt,
                    sourcePolicy: cached.sourcePolicy,
                    tools: cached.tools
                };
            }
            const loaded = await store.loadDetailed();
            if (loaded.status === 'corrupt') {
                // Graphify 0.9.118: 동시 쓰기 직전이나 파일 손상 시 동일 루트의 기존 유효 그래프를 유지한다.
                const prior = this.projectCache.get(root);
                if (prior && prior.indexBuilt) {
                    return {
                        root,
                        store,
                        graphData: prior.graphData,
                        indexBuilt: prior.indexBuilt,
                        sourcePolicy: prior.sourcePolicy,
                        tools: prior.tools
                    };
                }
            }
            const sourcePolicy = new SourcePolicy(root);
            sourcePolicy.restoreInputs(loaded.data?.sourcePolicyInputs || []);
            const graphData: GraphData = loaded.data ? filterGraphSources(loaded.data, sourcePolicy) : { version: '1.0', symbols: {}, relations: {} };
            const indexBuilt = loaded.data !== null;
            const tools = new GraphTools(() => graphData, () => root);
            if (loaded.data) {
                this.rememberProjectCache(root, {
                    filePath: activeFile,
                    mtimeMs: stat.mtimeMs,
                    ctimeMs: stat.ctimeMs,
                    dev: stat.dev,
                    ino: stat.ino,
                    size: stat.size,
                    graphData,
                    indexBuilt,
                    sourcePolicy,
                    tools
                });
            } else {
                this.projectCache.delete(root);
            }
            return { root, store, graphData, indexBuilt, sourcePolicy, tools };
        }

        this.projectCache.delete(root);
        const sourcePolicy = new SourcePolicy(root);
        const emptyGraph: GraphData = { version: '1.0', symbols: {}, relations: {} };
        return {
            root,
            store,
            graphData: emptyGraph,
            indexBuilt: false,
            sourcePolicy,
            tools: new GraphTools(() => emptyGraph, () => root)
        };
    }

    /** MCP `get_index_status`와 CLI `status`가 공유하는 단일 상태 응답을 조립한다. */
    private buildStatusPayload(ctx: LoadedProjectContext, includeMcpMeta: boolean) {
        const paths = ctx.store.getPaths();
        return {
            status: ctx.indexBuilt ? 'Ready' : 'NotBuilt',
            workspaceRoot: ctx.root,
            symbolsCount: Object.keys(ctx.graphData.symbols).length,
            relationsCount: Object.keys(ctx.graphData.relations).length,
            needsRebuild: ctx.indexBuilt && (ctx.graphData.extractionVersion !== EXTRACTION_VERSION
                || ctx.graphData.sourcePolicyFingerprint !== ctx.sourcePolicy.fingerprint()),
            extractionVersion: EXTRACTION_VERSION,
            includeExternal: ctx.graphData.includeExternal ?? false,
            supportedLanguages: SUPPORTED_LANGUAGES,
            supportedExtensions: SUPPORTED_EXTENSIONS,
            cachePath: paths.cachePath,
            graphPath: paths.graphPath,
            reportPath: paths.reportPath,
            htmlPath: paths.htmlPath,
            htmlDataDir: paths.htmlDataDir,
            ...(includeMcpMeta ? { generationMode: 'manual', buildTool: 'build_index' } : {})
        };
    }

    /** 그래프 생성 및 심볼·호출·서브그래프·커뮤니티·순환 조회 도구 14개를 등록한다. */
    private registerTools() {
        const projectPathParam = z.string().optional().describe("분석할 프로젝트 루트 절대 경로 (생략 시 서버 기본 작업 영역 사용)");
        const pathPrefixParam = z.string().optional().describe("특정 서브프로젝트·폴더 상대 경로로 결과 제한 (예: KAMI_frontend)");
        const excludePathsParam = z.array(z.string()).optional().describe("탐색·시드·브릿지에서 제외할 상대 경로 접두사 목록");
        const maxCharsParam = z.number().int().min(512).optional().describe(`응답 JSON 최대 문자 수 (기본 ${DEFAULT_MAX_CHARS})`);

        this.server.tool('build_index',
            '프로젝트의 코드 그래프(graph-cache.json, graph.json, GRAPH_REPORT.md, graph.html, graph-data/)를 생성·갱신합니다. 소스는 변경하지 않으며 .tools/.graphify에 저장합니다.',
            { project_path: projectPathParam },
            async ({ project_path }) => {
                try {
                    const root = this.resolveTargetRoot(project_path);
                    const result = await buildProjectIndex(root, path.resolve(__dirname, '../..'));
                    await this.reloadIndexIfNeeded(root, true);
                    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
                } catch (error) {
                    return { isError: true, content: [{ type: 'text' as const, text: `그래프 생성 실패: ${error}` }] };
                }
            });

        this.server.tool("search_symbols",
            "이름이나 식별자 패턴으로 함수·클래스·인터페이스 심볼을 검색합니다.",
            {
                query: z.string().describe("검색할 심볼 이름 또는 부분 문자열"),
                max_nodes: z.number().int().min(1).optional().describe("최대 반환 개수 (기본 30)"),
                path_prefix: pathPrefixParam,
                exclude_paths: excludePathsParam,
                max_chars: maxCharsParam,
                project_path: projectPathParam
            },
            async ({ query, max_nodes, path_prefix, exclude_paths, max_chars, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const results = tools.searchSymbols(query, max_nodes ?? 30, { pathPrefix: path_prefix, excludePaths: exclude_paths });
                return { content: [{ type: "text", text: formatBoundedJson(results, max_chars) }] };
            }
        );

        this.server.tool("get_symbol_info",
            "특정 심볼의 파일 위치, 범위, 종류 등 상세 정보를 조회합니다.",
            {
                symbol: z.string().describe("심볼 이름 또는 전체 식별자"),
                project_path: projectPathParam
            },
            async ({ symbol, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const info = tools.getSymbolInfo(symbol);
                return { content: [{ type: "text", text: info ? JSON.stringify(info, null, 2) : "Symbol not found" }] };
            }
        );

        this.server.tool("get_dependencies",
            "특정 심볼이나 모듈이 호출·임포트·상속하는 의존성 관계를 조회합니다.",
            {
                target: z.string().describe("대상 심볼 또는 모듈 이름"),
                path_prefix: pathPrefixParam,
                exclude_paths: excludePathsParam,
                limit: z.number().int().min(1).optional().describe("최대 반환 건수 (기본 50)"),
                max_chars: maxCharsParam,
                project_path: projectPathParam
            },
            async ({ target, path_prefix, exclude_paths, limit, max_chars, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const deps = tools.getDependencies(target, {
                    pathPrefix: path_prefix,
                    excludePaths: exclude_paths,
                    maxResults: limit ?? 50
                });
                return { content: [{ type: "text", text: formatBoundedJson(deps, max_chars) }] };
            }
        );

        this.server.tool("get_callers",
            "특정 함수를 호출하는 모든 상위 호출자(caller) 관계를 찾습니다.",
            {
                target: z.string().describe("대상 함수 또는 메서드 이름"),
                path_prefix: pathPrefixParam,
                exclude_paths: excludePathsParam,
                limit: z.number().int().min(1).optional().describe("최대 반환 건수 (기본 50)"),
                max_chars: maxCharsParam,
                project_path: projectPathParam
            },
            async ({ target, path_prefix, exclude_paths, limit, max_chars, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const callers = tools.getCallers(target, {
                    pathPrefix: path_prefix,
                    excludePaths: exclude_paths,
                    maxResults: limit ?? 50
                });
                return { content: [{ type: "text", text: formatBoundedJson(callers, max_chars) }] };
            }
        );

        this.server.tool("get_callees",
            "특정 함수가 내부에서 호출하는 하위 피호출자(callee) 관계를 찾습니다.",
            {
                target: z.string().describe("대상 함수 또는 메서드 이름"),
                path_prefix: pathPrefixParam,
                exclude_paths: excludePathsParam,
                limit: z.number().int().min(1).optional().describe("최대 반환 건수 (기본 50)"),
                max_chars: maxCharsParam,
                project_path: projectPathParam
            },
            async ({ target, path_prefix, exclude_paths, limit, max_chars, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const callees = tools.getCallees(target, {
                    pathPrefix: path_prefix,
                    excludePaths: exclude_paths,
                    maxResults: limit ?? 50
                });
                return { content: [{ type: "text", text: formatBoundedJson(callees, max_chars) }] };
            }
        );

        this.server.tool("get_impact",
            "특정 심볼을 수정할 때 직·간접적으로 영향받는 상위 호출·상속 심볼 범위를 분석합니다.",
            {
                target: z.string().describe("대상 심볼 이름"),
                max_depth: z.number().int().min(1).optional().describe("최대 추적 홉 깊이 (기본 3)"),
                path_prefix: pathPrefixParam,
                exclude_paths: excludePathsParam,
                limit: z.number().int().min(1).optional().describe("최대 반환 심볼 수 (기본 100)"),
                max_chars: maxCharsParam,
                project_path: projectPathParam
            },
            async ({ target, max_depth, path_prefix, exclude_paths, limit, max_chars, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const impact = tools.getImpact(target, max_depth ?? 3, {
                    pathPrefix: path_prefix,
                    excludePaths: exclude_paths,
                    maxResults: limit ?? 100
                });
                return { content: [{ type: "text", text: formatBoundedJson(impact, max_chars) }] };
            }
        );

        this.server.tool("query_graph",
            "질의어 또는 지정 시드에서 BFS/DFS로 주변 서브그래프 문맥을 탐색합니다. 혼합 프로젝트에서는 path_prefix·exclude_paths로 범위를 제한할 수 있습니다.",
            {
                question: z.string().describe("검색할 키워드, 심볼 이름 또는 질문"),
                mode: z.enum(["bfs", "dfs"]).optional().describe("탐색 방식: bfs(기본) 또는 dfs"),
                depth: z.number().int().min(1).optional().describe("탐색 깊이 (기본 3)"),
                max_nodes: z.number().int().min(1).optional().describe("최대 반환 노드 수 (기본 30)"),
                seeds: z.array(z.string()).optional().describe("탐색을 시작할 명시적 심볼/파일 ID·이름 목록"),
                path_prefix: pathPrefixParam,
                exclude_paths: excludePathsParam,
                demote_docs: z.boolean().optional().describe("문서·설정 노드 시드 감점 여부 (기본 true)"),
                max_chars: maxCharsParam,
                project_path: projectPathParam
            },
            async ({ question, mode, depth, max_nodes, seeds, path_prefix, exclude_paths, demote_docs, max_chars, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const result = tools.queryGraph(question, mode ?? "bfs", depth ?? 3, max_nodes ?? 30, {
                    seeds,
                    pathPrefix: path_prefix,
                    excludePaths: exclude_paths,
                    demoteDocs: demote_docs
                });
                return { content: [{ type: "text", text: formatBoundedJson(result, max_chars) }] };
            }
        );

        this.server.tool("shortest_path",
            "두 심볼 또는 파일 사이의 최단 연결 경로(BFS)를 찾습니다.",
            {
                source: z.string().describe("출발 심볼 또는 파일 이름"),
                target: z.string().describe("도착 심볼 또는 파일 이름"),
                max_hops: z.number().int().min(1).optional().describe("최대 허용 홉 수 (기본 8)"),
                path_prefix: pathPrefixParam,
                exclude_paths: excludePathsParam,
                project_path: projectPathParam
            },
            async ({ source, target, max_hops, path_prefix, exclude_paths, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const result = tools.findShortestPath(source, target, max_hops ?? 8, {
                    pathPrefix: path_prefix,
                    excludePaths: exclude_paths
                });
                return { content: [{ type: "text", text: formatBoundedJson(result) }] };
            }
        );

        this.server.tool("get_god_nodes",
            "프로젝트에서 가장 연결이 집중된 핵심 추상화 심볼(God Nodes) 상위 목록을 조회합니다.",
            {
                top_n: z.number().int().min(0).optional().describe("반환할 상위 심볼 수 (기본 10)"),
                path_prefix: pathPrefixParam,
                exclude_paths: excludePathsParam,
                project_path: projectPathParam
            },
            async ({ top_n, path_prefix, exclude_paths, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const result = tools.getGodNodes(top_n ?? 10, {
                    pathPrefix: path_prefix,
                    excludePaths: exclude_paths
                });
                return { content: [{ type: "text", text: formatBoundedJson(result) }] };
            }
        );

        this.server.tool("get_communities",
            "코드 그래프의 모듈 커뮤니티 목록과 응집도(Cohesion), 또는 특정 커뮤니티 상세 노드를 조회합니다.",
            {
                community_id: z.number().int().min(0).optional().describe("특정 커뮤니티 번호 (생략 시 상위 요약 반환)"),
                limit: z.number().int().min(1).optional().describe("반환할 최대 커뮤니티·멤버 수 (기본 30)"),
                path_prefix: pathPrefixParam,
                exclude_paths: excludePathsParam,
                max_chars: maxCharsParam,
                project_path: projectPathParam
            },
            async ({ community_id, limit, path_prefix, exclude_paths, max_chars, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const result = tools.getCommunities(community_id, {
                    limit: limit ?? 30,
                    pathPrefix: path_prefix,
                    excludePaths: exclude_paths
                });
                return { content: [{ type: "text", text: formatBoundedJson(result, max_chars) }] };
            }
        );

        this.server.tool("import_cycles",
            "파일 간 순환 임포트(Import Cycles)를 최단 순환 우선으로 조회합니다.",
            {
                top_n: z.number().int().min(0).optional().describe("반환할 최대 순환 수 (기본 20)"),
                path_prefix: pathPrefixParam,
                max_chars: maxCharsParam,
                project_path: projectPathParam
            },
            async ({ top_n, path_prefix, max_chars, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const result = tools.getImportCycles(top_n ?? 20, { pathPrefix: path_prefix });
                return { content: [{ type: "text", text: formatBoundedJson(result, max_chars) }] };
            }
        );

        this.server.tool("get_project_overview",
            "프로젝트(및 감지된 서브프로젝트)의 파일·심볼·관계·커뮤니티·순환 통계와 핵심 노드를 요약합니다.",
            {
                path_prefix: pathPrefixParam,
                max_chars: maxCharsParam,
                project_path: projectPathParam
            },
            async ({ path_prefix, max_chars, project_path }) => {
                const { tools } = await this.reloadIndexIfNeeded(project_path);
                const overview = tools.getProjectOverview({ pathPrefix: path_prefix });
                return { content: [{ type: "text", text: formatBoundedJson(overview, max_chars) }] };
            }
        );

        this.server.tool("get_index_status",
            "현재 프로젝트 그래프 색인 상태, 산출물 경로, 지원 언어 목록을 확인합니다.",
            { project_path: projectPathParam },
            async ({ project_path }) => {
                const ctx = await this.reloadIndexIfNeeded(project_path);
                return {
                    content: [{ type: "text", text: JSON.stringify(this.buildStatusPayload(ctx, true), null, 2) }]
                };
            }
        );
    }

    /** CLI 모드에서 단일 명령을 실행하고 결과를 반환한다. */
    public async executeCliCommand(command: string, args: string[]): Promise<string> {
        switch (command) {
            case 'build': {
                const root = this.resolveTargetRoot(args[0]);
                const result = await buildProjectIndex(root, path.resolve(__dirname, '../..'));
                return JSON.stringify(result, null, 2);
            }
            case 'watch': {
                const root = this.resolveTargetRoot(args[0]);
                const debounceMs = Math.max(200, Number(args[1]) * 1000 || 2500);
                let failWatch: ((err: unknown) => void) | undefined;
                const watcher = new ProjectWatcher(root, path.resolve(__dirname, '../..'), {
                    debounceMs,
                    onRebuildStart: files => console.error(`[graph-mcp watch] 변경 감지 (${files.length}개 파일) -> 그래프 갱신 시작...`),
                    onRebuildDone: res => console.error(`[graph-mcp watch] 갱신 완료: 파일 ${res.filesIndexed}개, 심볼 ${res.symbolsCount}개, 관계 ${res.relationsCount}개`),
                    onRebuildError: err => console.error(`[graph-mcp watch] 갱신 실패: ${err}`),
                    onWatchError: err => failWatch?.(err)
                });
                watcher.start();
                console.error(`[graph-mcp watch] 감시 중: ${root} (디바운스 ${debounceMs / 1000}초, 종료하려면 Ctrl+C)`);
                await new Promise<void>((resolve, reject) => {
                    const cleanup = () => {
                        process.off('SIGINT', onSignal);
                        process.off('SIGTERM', onSignal);
                    };
                    const onSignal = () => { cleanup(); watcher.stop(); resolve(); };
                    failWatch = err => { cleanup(); watcher.stop(); reject(err); };
                    process.once('SIGINT', onSignal);
                    process.once('SIGTERM', onSignal);
                });
                return JSON.stringify({ status: 'Stopped', workspaceRoot: root }, null, 2);
            }
            case 'status': {
                const ctx = await this.reloadIndexIfNeeded(args[0]);
                return JSON.stringify(this.buildStatusPayload(ctx, false), null, 2);
            }
            case 'overview': {
                const { tools } = await this.reloadIndexIfNeeded(args[0]);
                return formatBoundedJson(tools.getProjectOverview());
            }
            case 'search': {
                const { tools } = await this.reloadIndexIfNeeded(args[1]);
                return formatBoundedJson(tools.searchSymbols(args[0] || ''));
            }
            case 'symbol': {
                const { tools } = await this.reloadIndexIfNeeded(args[1]);
                return JSON.stringify(tools.getSymbolInfo(args[0] || ''), null, 2);
            }
            case 'def': {
                const { root, tools } = await this.reloadIndexIfNeeded(args[1]);
                const symbol = tools.getSymbolInfo(args[0] || '');
                return symbol ? `${portableId(symbol.filePath, root)}:${symbol.range.start.line + 1} ${symbol.name}` : '정의를 찾지 못했습니다.';
            }
            case 'outline': {
                const { root, graphData } = await this.reloadIndexIfNeeded(args[1]);
                const target = (args[0] || '').replace(/\\/g, '/');
                return Object.values(graphData.symbols)
                    .filter(symbol => portableId(symbol.filePath, root) === target || symbol.filePath === args[0])
                    .sort((a, b) => a.range.start.line - b.range.start.line || a.name.localeCompare(b.name))
                    .slice(0, 100)
                    .map(symbol => `${portableId(symbol.filePath, root)}:${symbol.range.start.line + 1} ${symbol.kind} ${symbol.name}`).join('\n');
            }
            case 'dependencies': {
                const { tools } = await this.reloadIndexIfNeeded(args[1]);
                return formatBoundedJson(tools.getDependencies(args[0] || '', { maxResults: 50 }));
            }
            case 'callers': {
                const { tools } = await this.reloadIndexIfNeeded(args[1]);
                return formatBoundedJson(tools.getCallers(args[0] || '', { maxResults: 50 }));
            }
            case 'callees': {
                const { tools } = await this.reloadIndexIfNeeded(args[1]);
                return formatBoundedJson(tools.getCallees(args[0] || '', { maxResults: 50 }));
            }
            case 'impact': {
                const { tools } = await this.reloadIndexIfNeeded(args[1]);
                return formatBoundedJson(tools.getImpact(args[0] || '', 3, { maxResults: 100 }));
            }
            case 'query': {
                const { tools } = await this.reloadIndexIfNeeded(args[1]);
                return formatBoundedJson(tools.queryGraph(args[0] || ''));
            }
            case 'path': {
                const { tools } = await this.reloadIndexIfNeeded(args[2]);
                return formatBoundedJson(tools.findShortestPath(args[0] || '', args[1] || ''));
            }
            case 'god-nodes': {
                const { tools } = await this.reloadIndexIfNeeded(args[0]);
                return formatBoundedJson(tools.getGodNodes(10));
            }
            case 'communities': {
                const { tools } = await this.reloadIndexIfNeeded(args[0]);
                return formatBoundedJson(tools.getCommunities(undefined, { limit: 30 }));
            }
            case 'cycles': {
                const { tools } = await this.reloadIndexIfNeeded(args[0]);
                return formatBoundedJson(tools.getImportCycles(20));
            }
            case 'report': {
                const { store } = await this.reloadIndexIfNeeded(args[0]);
                const reportPath = store.getPaths().reportPath;
                if (!fs.existsSync(reportPath)) {
                    throw new Error(`리포트 파일이 없습니다. 먼저 build 명령을 실행하세요: ${reportPath}`);
                }
                return fs.readFileSync(reportPath, 'utf8');
            }
            default:
                return [
                    '사용법: graph-mcp.cmd <명령> [인수...]',
                    '  build [project_path]                 프로젝트 코드 그래프 생성 (.tools/.graphify)',
                    '  status [project_path]                색인 상태 및 산출물 경로 확인',
                    '  overview [project_path]              프로젝트 전체 통계·서브프로젝트 및 핵심 노드 요약',
                    '  query <question> [project_path]      키워드 기반 BFS 서브그래프 문맥 탐색',
                    '  path <source> <target> [project_path] 두 심볼·파일 간 최단 경로 탐색',
                    '  god-nodes [project_path]             가장 연결이 집중된 핵심 심볼 조회',
                    '  communities [project_path]           탐지된 커뮤니티 및 응집도 조회',
                    '  cycles [project_path]                파일 간 순환 임포트 조회',
                    '  search <query> [project_path]        심볼 이름 검색',
                    '  symbol <name> [project_path]         단일 심볼 상세 정보 조회',
                    '  def <name> [project_path]            정의 위치를 file:line으로 짧게 조회',
                    '  outline <file> [project_path]        파일의 선언 위치를 최대 100개 조회',
                    '  callers <name> [project_path]        상위 호출자(caller) 조회',
                    '  callees <name> [project_path]        하위 피호출자(callee) 조회',
                    '  impact <name> [project_path]         변경 시 영향받는 상위 심볼 추적',
                    '  report [project_path]                생성된 GRAPH_REPORT.md 출력'
                ].join('\n');
        }
    }

    /** 전달된 MCP 전송 채널에 서버를 연결한다. */
    public connect(transport: import("@modelcontextprotocol/sdk/shared/transport.js").Transport) {
        return this.server.connect(transport);
    }

    /** 연결된 MCP 서버를 종료한다. */
    public close() {
        return this.server.close();
    }

    /** stdout을 MCP 전용으로 유지하며 stdio 전송을 시작한다. */
    public async start() {
        await this.reloadIndexIfNeeded();
        const transport = new StdioServerTransport();
        await this.server.connect(transport);
        console.error("Lightweight Graph MCP server started");
    }
}

const CLI_COMMANDS = new Set([
    'build', 'watch', 'status', 'overview', 'search', 'symbol', 'dependencies',
    'callers', 'callees', 'impact', 'query', 'path', 'god-nodes', 'communities', 'cycles',
    'report', 'def', 'outline', 'help', '--help', '-h'
]);

if (require.main === module) {
    const firstArg = process.argv[2];
    if (firstArg && CLI_COMMANDS.has(firstArg)) {
        const server = new GraphMcpServer(process.cwd());
        server.executeCliCommand(firstArg, process.argv.slice(3))
            .then(output => {
                process.stdout.write(output + '\n');
            })
            .catch(err => {
                console.error(`Graph MCP CLI 오류: ${err.message || err}`);
                process.exit(1);
            });
    } else {
        const workspaceRoot = (firstArg === 'serve' ? process.argv[3] : firstArg) || process.cwd();
        const server = new GraphMcpServer(workspaceRoot);
        server.start().catch(err => {
            console.error("Failed to start MCP server:", err);
            process.exit(1);
        });
    }
}
