import * as path from 'path';
import { GraphData, SymbolInfo, Relation } from '../common/types';
import { buildExportedGraph, ExportedLink, ExportedNode, GodNodeInfo, portableId } from '../storage/export';

/** 자연어 질문에서 시드 선택을 왜곡하는 영어·한국어 질문 불용어 목록이다. */
const QUERY_STOPWORDS = new Set([
    'how', 'what', 'why', 'when', 'where', 'which', 'who', 'whom', 'whose',
    'does', 'did', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
    'can', 'could', 'should', 'would', 'will', 'shall', 'may', 'might', 'must',
    'has', 'have', 'had', 'the', 'and', 'but', 'not', 'for', 'from', 'with',
    'without', 'into', 'onto', 'that', 'this', 'these', 'those', 'there', 'here',
    'work', 'works', 'working', 'get', 'gets', 'got', 'getting',
    '어떻게', '무엇', '무슨', '왜', '어디', '어디서', '언제', '누가', '어떤',
    '하는', '하고', '에서', '으로', '에게', '부터', '까지', '대한', '관련',
    '동작', '작동', '역할', '기능', '설명', '알려줘', '찾아줘', '보여줘'
]);

/** 시드 점수에서 코드보다 우선순위를 낮출 문서·텍스트·설정 파일 확장자 목록이다(Graphify 0.9.118). */
const DOC_AND_CONFIG_EXTENSIONS = new Set([
    '.md', '.mdx', '.qmd', '.skill', '.txt', '.rst', '.json', '.yaml', '.yml', '.xml'
]);

/** 경로 기반 조회 범위 필터 옵션이다. */
export interface QueryScopeOptions {
    pathPrefix?: string;
    excludePaths?: string[];
    maxResults?: number;
}

/** `query_graph` 서브그래프 탐색 옵션이다. */
export interface QueryGraphOptions {
    seeds?: string[];
    excludePaths?: string[];
    pathPrefix?: string;
    demoteDocs?: boolean;
}

/** AI 컨텍스트 소모를 줄이기 위해 중복 필드를 제거한 경량 노드 출력 형식이다. */
export interface CompactQueryNode {
    id: string;
    label: string;
    kind: string;
    source_file: string;
    source_location: string;
    community: number;
    community_name: string;
    external?: boolean;
}

/** AI 컨텍스트 소모를 줄이기 위해 중복 키를 제거한 경량 링크 출력 형식이다. */
export interface CompactQueryLink {
    source: string;
    target: string;
    relation: string;
    confidence: string;
    confidence_score: number;
    source_location: string;
    weight?: number;
}

/** 식별자(camelCase, PascalCase, snake_case)와 문장을 소문자 검색 토큰 배열로 분리한다. */
function tokenizeSearch(text: string): string[] {
    const expanded = text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
    return expanded
        .toLowerCase()
        .split(/[\s,.;:?!()[\]{}"'`/\\_\-+*=<>|&~@#$%^]+/)
        .filter(t => t.length >= 2);
}

/** POSIX 슬래시 기준으로 경로 접두사를 정규화한다. */
function normalizeScopePrefix(prefix?: string): string {
    if (!prefix) return '';
    return prefix.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
}

/** 파일 경로가 지정된 `pathPrefix` 및 `excludePaths` 범위 내에 있는지 판별한다. */
function matchesScope(relPath: string, pathPrefix: string, excludePrefixes: string[]): boolean {
    const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
    if (pathPrefix) {
        if (!norm || (norm !== pathPrefix && !norm.startsWith(`${pathPrefix}/`))) {
            return false;
        }
    }
    for (const ex of excludePrefixes) {
        if (!ex) continue;
        if (norm === ex || norm.startsWith(`${ex}/`) || norm.includes(`/${ex}/`) || norm.endsWith(`/${ex}`)) {
            return false;
        }
    }
    return true;
}

/** 스냅샷당 1회 지연 구축되어 모든 조회 도구가 O(degree)로 공유하는 불변 그래프 인덱스이다. */
class IndexedGraphSnapshot {
    public readonly symbolCount: number;
    public readonly relationCount: number;
    public readonly filesList: string[];
    public readonly fileSet: ReadonlySet<string>;
    public readonly symbolBySuffix = new Map<string, SymbolInfo>();
    public readonly symbolsByName = new Map<string, SymbolInfo[]>();
    public readonly membersByClass = new Map<string, string[]>();
    public readonly relationsBySource = new Map<string, Relation[]>();
    public readonly relationsByFile = new Map<string, Relation[]>();
    public readonly callersByTarget = new Map<string, Relation[]>();
    public readonly callersByShortName = new Map<string, Relation[]>();
    public readonly calleesBySource = new Map<string, Relation[]>();
    public readonly incomingSemanticByTarget = new Map<string, Relation[]>();
    public readonly supertypes = new Map<string, string[]>();

    private cachedExport: ReturnType<typeof buildExportedGraph> | null = null;
    private cachedNodeById: Map<string, ExportedNode> | null = null;
    private cachedSemanticAdj: Map<string, Array<{ next: string; link: ExportedLink }>> | null = null;
    private cachedFullAdj: Map<string, Array<{ next: string; link: ExportedLink }>> | null = null;
    private cachedLabelTokens: Map<string, string[]> | null = null;
    private cachedDocFlags: Set<string> | null = null;

    /** 원시 심볼·관계 맵을 1회 순회해 O(1)/O(degree) 조회용 인접 인덱스를 구축한다. */
    constructor(
        public readonly data: GraphData,
        public readonly root: string
    ) {
        const symbols = Object.values(data.symbols);
        const relations = Object.values(data.relations);
        this.symbolCount = symbols.length;
        this.relationCount = relations.length;

        const fileSet = new Set<string>(data.files || []);
        for (const sym of symbols) {
            fileSet.add(sym.filePath);
            const suffix = sym.id.includes('::') ? sym.id.slice(sym.id.indexOf('::') + 2) : sym.name;
            if (!this.symbolBySuffix.has(suffix)) {
                this.symbolBySuffix.set(suffix, sym);
            }
            const byNameList = this.symbolsByName.get(sym.name);
            if (byNameList) byNameList.push(sym);
            else this.symbolsByName.set(sym.name, [sym]);

            const sep = sym.id.lastIndexOf('::');
            if (sep > 0) {
                const ownerId = sym.id.slice(0, sep);
                const ownerKind = data.symbols[ownerId]?.kind;
                if (ownerKind === 'class' || ownerKind === 'interface') {
                    const members = this.membersByClass.get(ownerId);
                    if (members) members.push(sym.id);
                    else this.membersByClass.set(ownerId, [sym.id]);
                }
            }
        }
        this.filesList = [...fileSet];
        this.fileSet = fileSet;

        const pushMap = (map: Map<string, Relation[]>, key: string, rel: Relation) => {
            const list = map.get(key);
            if (list) list.push(rel);
            else map.set(key, [rel]);
        };

        for (const rel of relations) {
            pushMap(this.relationsBySource, rel.sourceId, rel);
            const srcFile = rel.sourceId.split('::')[0];
            if (srcFile) pushMap(this.relationsByFile, srcFile, rel);

            if (rel.kind === 'call') {
                pushMap(this.callersByTarget, rel.targetId, rel);
                pushMap(this.calleesBySource, rel.sourceId, rel);
                const shortName = rel.targetId.startsWith('unknown::')
                    ? rel.targetId.slice('unknown::'.length)
                    : (rel.targetId.includes('::') ? rel.targetId.slice(rel.targetId.lastIndexOf('::') + 2) : rel.targetId);
                if (shortName) pushMap(this.callersByShortName, shortName, rel);
            }

            if (['call', 'inherit', 'implement', 'reference'].includes(rel.kind)) {
                pushMap(this.incomingSemanticByTarget, rel.targetId, rel);
                if ((rel.kind === 'inherit' || rel.kind === 'implement') && data.symbols[rel.targetId]) {
                    const parents = this.supertypes.get(rel.sourceId);
                    if (parents) parents.push(rel.targetId);
                    else this.supertypes.set(rel.sourceId, [rel.targetId]);
                }
            }
        }
    }

    /** 내보내기 그래프(커뮤니티·핵심 노드·서브프로젝트·순환)를 필요 시 1회만 계산한다. */
    public getExported(): ReturnType<typeof buildExportedGraph> {
        if (!this.cachedExport) {
            this.cachedExport = buildExportedGraph(this.data, this.root);
        }
        return this.cachedExport;
    }

    /** 포터블 ID 기반 O(1) 노드 맵과 문서·토큰 보조 인덱스를 반환한다. */
    public getQueryStructures() {
        const exported = this.getExported();
        if (!this.cachedNodeById) {
            this.cachedNodeById = new Map<string, ExportedNode>();
            this.cachedLabelTokens = new Map<string, string[]>();
            this.cachedDocFlags = new Set<string>();
            for (const n of exported.nodes) {
                this.cachedNodeById.set(n.id, n);
                this.cachedLabelTokens.set(n.id, tokenizeSearch(n.label));
                const ext = path.posix.extname(n.source_file || '').toLowerCase();
                if (DOC_AND_CONFIG_EXTENSIONS.has(ext)) {
                    this.cachedDocFlags.add(n.id);
                }
            }
        }
        return {
            exported,
            nodeById: this.cachedNodeById,
            labelTokensById: this.cachedLabelTokens!,
            docNodeIds: this.cachedDocFlags!
        };
    }

    /** BFS/최단 경로 탐색이 공유하는 무방향 인접 리스트(의미 전용 / 전체 포함)를 반환한다. */
    public getAdjacency(includeContains: boolean): Map<string, Array<{ next: string; link: ExportedLink }>> {
        if (!this.cachedFullAdj || !this.cachedSemanticAdj) {
            const exported = this.getExported();
            const full = new Map<string, Array<{ next: string; link: ExportedLink }>>();
            const semantic = new Map<string, Array<{ next: string; link: ExportedLink }>>();
            for (const n of exported.nodes) {
                full.set(n.id, []);
                semantic.set(n.id, []);
            }
            for (const link of exported.links) {
                full.get(link.source)?.push({ next: link.target, link });
                full.get(link.target)?.push({ next: link.source, link });
                if (link.relation !== 'contains') {
                    semantic.get(link.source)?.push({ next: link.target, link });
                    semantic.get(link.target)?.push({ next: link.source, link });
                }
            }
            this.cachedFullAdj = full;
            this.cachedSemanticAdj = semantic;
        }
        return includeContains ? this.cachedFullAdj : this.cachedSemanticAdj;
    }
}

/** 코드 그래프에 대한 심볼 검색·호출 추적·서브그래프 탐색·구조 분석 도구를 제공한다. */
export class GraphTools {
    private snapshot: IndexedGraphSnapshot | null = null;

    /** 그래프 데이터 공급자와 선택적 루트 경로를 연결한다. */
    constructor(private getGraphData: () => GraphData, private getWorkspaceRoot: () => string = () => '') {}

    /** 동일한 그래프 스냅샷과 루트에 대해 불변 조회 인덱스를 1회 구축해 재사용한다. */
    private getSnapshot(): IndexedGraphSnapshot {
        const data = this.getGraphData();
        const root = this.getWorkspaceRoot();
        const symbolCount = Object.keys(data.symbols).length;
        const relationCount = Object.keys(data.relations).length;
        if (
            this.snapshot &&
            this.snapshot.data === data &&
            this.snapshot.data.symbols === data.symbols &&
            this.snapshot.data.relations === data.relations &&
            this.snapshot.symbolCount === symbolCount &&
            this.snapshot.relationCount === relationCount &&
            this.snapshot.root === root
        ) {
            return this.snapshot;
        }
        this.snapshot = new IndexedGraphSnapshot(data, root);
        return this.snapshot;
    }

    /** 파일 경로가 스코프 필터를 통과하는지 확인한다. */
    private fileInScope(filePath: string, root: string, pathPrefix: string, excludePrefixes: string[]): boolean {
        if (!pathPrefix && excludePrefixes.length === 0) return true;
        const rel = portableId(filePath, root);
        return matchesScope(rel, pathPrefix, excludePrefixes);
    }

    /** 이름이나 식별자 패턴으로 심볼을 검색하고 일치도 순으로 반환한다. */
    public searchSymbols(query: string, maxNodes: number = 30, options?: QueryScopeOptions): SymbolInfo[] {
        maxNodes = Math.floor(maxNodes);
        if (maxNodes <= 0) return [];
        const snap = this.getSnapshot();
        const data = snap.data;
        const lowerQuery = query.toLowerCase().trim();
        const prefix = normalizeScopePrefix(options?.pathPrefix);
        const excludes = (options?.excludePaths || []).map(normalizeScopePrefix).filter(Boolean);
        const scored: Array<{ score: number; sym: SymbolInfo }> = [];

        for (const id in data.symbols) {
            const sym = data.symbols[id];
            if (!this.fileInScope(sym.filePath, snap.root, prefix, excludes)) continue;
            const lowerName = sym.name.toLowerCase();
            const lowerId = id.toLowerCase();
            if (lowerName === lowerQuery) {
                scored.push({ score: 100, sym });
            } else if (lowerName.startsWith(lowerQuery)) {
                scored.push({ score: 80, sym });
            } else if (lowerName.includes(lowerQuery)) {
                scored.push({ score: 60, sym });
            } else if (lowerId.includes(lowerQuery)) {
                scored.push({ score: 40, sym });
            }
        }
        scored.sort((a, b) => b.score - a.score || a.sym.id.localeCompare(b.sym.id));
        return scored.slice(0, maxNodes).map(item => item.sym);
    }

    /** 정확한 절대·상대 ID를 우선하고, 접미사·짧은 이름은 유일한 후보일 때만 반환한다. */
    public getSymbolInfo(symbolName: string): SymbolInfo | null {
        const snap = this.getSnapshot();
        const data = snap.data;
        if (Object.prototype.hasOwnProperty.call(data.symbols, symbolName)) {
            return data.symbols[symbolName];
        }
        const trimmed = symbolName.trim();
        if (!trimmed) return null;
        const norm = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
        const root = snap.root;
        const entries = Object.entries(data.symbols);

        // 1단계: 정규화된 절대 ID 또는 프로젝트 상대 ID의 정확한 일치
        for (const [id, sym] of entries) {
            const normId = id.replace(/\\/g, '/');
            if (normId === norm || (root && portableId(id, root) === norm)) {
                return sym;
            }
        }

        // 2단계: 경로·스코프 접미사 일치 (유일한 1개일 때만 허용)
        const suffixMatches = entries.filter(([id]) => {
            const normId = id.replace(/\\/g, '/');
            return normId.endsWith(`/${norm}`) || normId.endsWith(`::${norm}`);
        });
        if (suffixMatches.length === 1) return suffixMatches[0][1];
        if (suffixMatches.length > 1) return null;

        // 3단계: 경로 구분자가 없는 단순 이름 일치 (유일한 1개일 때만 허용)
        if (!norm.includes('/') && !norm.includes('::')) {
            const byName = snap.symbolsByName.get(trimmed);
            if (byName && byName.length === 1) return byName[0];
        }
        return null;
    }

    /** 정확한 절대·상대 경로를 우선하고, 접미사 경로는 유일할 때만 파일 경로를 선택한다. */
    private resolveFilePath(target: string, files: string[], root: string): string | undefined {
        const trimmed = target.trim();
        if (!trimmed) return undefined;
        const normTarget = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
        const uniqueFiles = [...new Set(files)];

        for (const file of uniqueFiles) {
            const normFile = file.replace(/\\/g, '/');
            if (file === target || normFile === normTarget || (root !== '' && portableId(file, root) === normTarget)) {
                return file;
            }
        }
        const suffixMatches = uniqueFiles.filter(file => file.replace(/\\/g, '/').endsWith(`/${normTarget}`));
        return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
    }

    /** 특정 심볼 또는 파일(절대·상대 경로 모두 지원)이 의존하는 모든 관계를 반환한다. */
    public getDependencies(target: string, options?: QueryScopeOptions): Relation[] {
        const snap = this.getSnapshot();
        const targetSym = this.getSymbolInfo(target);
        const matchedFile = this.resolveFilePath(target, snap.filesList, snap.root);
        if (!targetSym && !matchedFile) return [];

        let results: Relation[];
        if (matchedFile) {
            results = [...(snap.relationsByFile.get(matchedFile) || [])];
        } else {
            const symRels = snap.relationsBySource.get(targetSym!.id) || [];
            const fileRels = snap.relationsBySource.get(targetSym!.filePath) || [];
            results = targetSym!.id === targetSym!.filePath ? [...symRels] : [...symRels, ...fileRels];
        }
        return this.filterRelations(results, snap.root, options);
    }

    /** 대상 심볼을 호출하는 모든 관계를 O(degree)로 반환한다. */
    public getCallers(target: string, options?: QueryScopeOptions): Relation[] {
        const snap = this.getSnapshot();
        const targetSym = this.getSymbolInfo(target);
        const targetName = targetSym ? targetSym.name : target.split('::').pop() || target;
        const seen = new Set<string>();
        const results: Relation[] = [];

        const append = (list?: Relation[]) => {
            if (!list) return;
            for (const rel of list) {
                if (!seen.has(rel.id)) {
                    seen.add(rel.id);
                    results.push(rel);
                }
            }
        };

        append(snap.callersByTarget.get(target));
        if (targetSym) append(snap.callersByTarget.get(targetSym.id));
        if (!target.includes('::')) {
            append(snap.callersByShortName.get(target));
            append(snap.callersByTarget.get(`unknown::${targetName}`));
        }
        return this.filterRelations(results, snap.root, options);
    }

    /** 대상 심볼이 호출하는 모든 함수 관계를 O(degree)로 반환한다. */
    public getCallees(target: string, options?: QueryScopeOptions): Relation[] {
        const snap = this.getSnapshot();
        const targetSym = this.getSymbolInfo(target);
        if (!targetSym) return [];
        const results = [...(snap.calleesBySource.get(targetSym.id) || [])];
        return this.filterRelations(results, snap.root, options);
    }

    /** 관계 목록에 경로 스코프와 최대 반환 건수 제한을 적용한다. */
    private filterRelations(relations: Relation[], root: string, options?: QueryScopeOptions): Relation[] {
        const prefix = normalizeScopePrefix(options?.pathPrefix);
        const excludes = (options?.excludePaths || []).map(normalizeScopePrefix).filter(Boolean);
        const snapshot = this.getSnapshot();
        let filtered = snapshot.data.includeExternal === false
            ? relations.filter(relation => relation.kind !== 'import' || snapshot.fileSet.has(relation.targetId))
            : relations;
        if (prefix || excludes.length > 0) {
            filtered = filtered.filter(rel => {
                const srcFile = rel.sourceId.split('::')[0];
                return this.fileInScope(srcFile, root, prefix, excludes);
            });
        }
        if (options?.maxResults !== undefined) {
            const limit = Math.max(0, Math.floor(options.maxResults));
            return filtered.slice(0, limit);
        }
        return filtered;
    }

    /** 대상 심볼(클래스 멤버·오버라이드 메서드·타입 참조 포함) 변경 시 직·간접적으로 영향받는 상위 심볼을 최대 깊이까지 추적한다. */
    public getImpact(target: string, maxDepth: number = 3, options?: QueryScopeOptions): SymbolInfo[] {
        const snap = this.getSnapshot();
        const data = snap.data;
        const impact: SymbolInfo[] = [];
        const visited = new Set<string>();
        const prefix = normalizeScopePrefix(options?.pathPrefix);
        const excludes = (options?.excludePaths || []).map(normalizeScopePrefix).filter(Boolean);
        const maxResults = options?.maxResults !== undefined ? Math.max(0, Math.floor(options.maxResults)) : Infinity;
        if (maxResults === 0) return [];

        const startSym = this.getSymbolInfo(target);
        const queue: Array<{ targetKey: string; depth: number }> = [
            { targetKey: startSym ? startSym.id : target, depth: 0 }
        ];
        if (startSym) {
            visited.add(startSym.id);
            // 클래스나 인터페이스가 대상이면 소속 메서드·프로퍼티(depth 0 시드)에 대한 호출자도 변경 영향 범위에 포함한다(#1669).
            if (startSym.kind === 'class' || startSym.kind === 'interface') {
                for (const memberId of snap.membersByClass.get(startSym.id) || []) {
                    if (!visited.has(memberId)) {
                        visited.add(memberId);
                        queue.push({ targetKey: memberId, depth: 0 });
                    }
                }
            }
        }

        /** 중첩 클래스·Python 메서드와 중간 구현이 없는 상속도 순환 없이 탐색한다. */
        const findOverriddenSuperMethods = (methodSymId: string): string[] => {
            const sym = data.symbols[methodSymId];
            if (!sym || !['function', 'method'].includes(sym.kind)) return [];
            const ownerClassId = methodSymId.slice(0, methodSymId.lastIndexOf('::'));
            if (!['class', 'interface'].includes(data.symbols[ownerClassId]?.kind)) return [];
            const results: string[] = [];
            const owners = [ownerClassId];
            const seen = new Set(owners);
            for (let head = 0; head < owners.length; head++) {
                for (const parent of snap.supertypes.get(owners[head]) || []) {
                    if (seen.has(parent)) continue;
                    seen.add(parent);
                    owners.push(parent);
                    const superMethodId = `${parent}::${sym.name}`;
                    if (data.symbols[superMethodId]) results.push(superMethodId);
                }
            }
            return results;
        };

        for (let head = 0; head < queue.length && impact.length < maxResults; head++) {
            const { targetKey, depth } = queue[head];
            if (depth >= maxDepth) continue;

            const targets = [targetKey];
            for (const superMethodId of findOverriddenSuperMethods(targetKey)) {
                if (!visited.has(superMethodId)) {
                    visited.add(superMethodId);
                    targets.push(superMethodId);
                }
            }

            const edges = targets.flatMap(id => snap.incomingSemanticByTarget.get(id) || []);
            // 심볼을 찾지 못한 짧은 이름 요청만 접미사 후보를 허용한다.
            const candidates = !startSym && !targetKey.includes('::')
                ? [...snap.incomingSemanticByTarget.entries()]
                    .filter(([id]) => id.endsWith(`::${targetKey}`))
                    .flatMap(([, relations]) => relations)
                    .concat(edges)
                : edges;
            for (const rel of candidates) {
                const sym = data.symbols[rel.sourceId];
                if (sym && !visited.has(rel.sourceId)) {
                    visited.add(rel.sourceId);
                    if (this.fileInScope(sym.filePath, snap.root, prefix, excludes)) {
                        impact.push(sym);
                        if (impact.length >= maxResults) break;
                    }
                    queue.push({ targetKey: rel.sourceId, depth: depth + 1 });
                }
            }
        }
        return impact;
    }

    /** 가장 연결이 많은 핵심 추상화 심볼(God Nodes) 상위 목록을 반환한다. */
    public getGodNodes(topN: number = 10, options?: QueryScopeOptions): GodNodeInfo[] {
        topN = Math.floor(topN);
        if (topN <= 0) return [];
        const exported = this.getSnapshot().getExported();
        const prefix = normalizeScopePrefix(options?.pathPrefix);
        const excludes = (options?.excludePaths || []).map(normalizeScopePrefix).filter(Boolean);
        if (!prefix && excludes.length === 0) {
            return exported.godNodes.slice(0, topN);
        }
        return exported.godNodes
            .filter(g => matchesScope(g.source_file || g.id, prefix, excludes))
            .slice(0, topN);
    }

    /** 탐지된 커뮤니티 요약(경로 필터·개수 제한 지원)과 특정 커뮤니티의 소속 노드를 반환한다. */
    public getCommunities(communityId?: number, options?: { limit?: number; pathPrefix?: string; excludePaths?: string[] }) {
        const exported = this.getSnapshot().getExported();
        const prefix = normalizeScopePrefix(options?.pathPrefix);
        const excludes = (options?.excludePaths || []).map(normalizeScopePrefix).filter(Boolean);
        const hasScope = Boolean(prefix || excludes.length > 0);
        const limit = options?.limit !== undefined ? Math.max(0, Math.floor(options.limit)) : undefined;

        if (communityId !== undefined) {
            const community = exported.communities.find(c => c.id === communityId) || null;
            let members = exported.nodes.filter(n => n.community === communityId);
            if (hasScope) {
                members = members.filter(n => matchesScope(n.source_file || n.id, prefix, excludes));
            }
            const totalMembers = members.length;
            if (limit !== undefined) members = members.slice(0, limit);
            return {
                totalCommunities: exported.communities.length,
                totalMembers,
                communities: community ? [community] : [],
                members
            };
        }

        let communities = exported.communities;
        if (hasScope) {
            communities = communities.filter(c => c.files.some(f => matchesScope(f, prefix, excludes)));
        }
        const totalMatching = communities.length;
        if (limit !== undefined) {
            communities = communities.slice(0, limit);
        }
        // 전체 커뮤니티 목록 조회 시 파일 배열이 토큰을 과도하게 차지하지 않도록 상위 5개만 요약한다.
        const compactCommunities = communities.map(c => ({
            id: c.id,
            name: c.name,
            size: c.size,
            cohesion: c.cohesion,
            hubSymbol: c.hubSymbol,
            fileCount: c.files.length,
            files: c.files.slice(0, 5),
            sampleNodes: c.sampleNodes
        }));
        return {
            totalCommunities: exported.communities.length,
            returnedCommunities: compactCommunities.length,
            ...(hasScope ? { matchingCommunities: totalMatching } : {}),
            communities: compactCommunities
        };
    }

    /** 파일 간 순환 임포트(Import Cycles)를 최단 순환 우선으로 반환한다(Graphify 0.9.123). */
    public getImportCycles(topN: number = 20, options?: { pathPrefix?: string }) {
        topN = Math.floor(topN);
        if (topN <= 0) {
            return { totalCycles: 0, cycles: [] as string[][] };
        }
        const exported = this.getSnapshot().getExported();
        const prefix = normalizeScopePrefix(options?.pathPrefix);
        const filtered = prefix
            ? exported.importCycles.filter(cycle => cycle.some(file => matchesScope(file, prefix, [])))
            : exported.importCycles;
        const cycles = filtered.slice(0, topN);
        return {
            totalCycles: filtered.length,
            returnedCycles: cycles.length,
            cycles
        };
    }

    /** 노드 조회 문자열을 ExportedNode로 해석한다(정확 ID 우선, 접미사·라벨 폴백). */
    private resolveExportedNode(nodes: ExportedNode[], nodeById: Map<string, ExportedNode>, q: string): ExportedNode | undefined {
        const trimmed = q.trim().replace(/\\/g, '/');
        if (!trimmed) return undefined;
        const exact = nodeById.get(trimmed);
        if (exact) return exact;
        const lower = trimmed.toLowerCase();
        return nodes.find(n => n.id.toLowerCase() === lower) ||
            nodes.find(n => n.id.endsWith(`::${trimmed}`) || n.id.endsWith(`/${trimmed}`)) ||
            nodes.find(n => n.id.toLowerCase().endsWith(`::${lower}`) || n.id.toLowerCase().endsWith(`/${lower}`)) ||
            nodes.find(n => n.label === trimmed) ||
            nodes.find(n => n.norm_label === lower) ||
            nodes.find(n => n.id.toLowerCase().includes(lower));
    }

    /** 지정된 경로 범위 내의 노드인지 판별한다(외부/미해결 노드는 exclude 대상이 아니면 브릿지로 허용 가능). */
    private exportedNodeAllowed(node: ExportedNode, prefix: string, excludes: string[]): boolean {
        if (!prefix && excludes.length === 0) return true;
        if (!node.source_file) return !prefix;
        return matchesScope(node.source_file, prefix, excludes);
    }

    /** 불용어 제거·IDF 가중치·문서 감점·명시 시드·경로 차단을 반영해 BFS/DFS 서브그래프를 탐색한다. */
    public queryGraph(
        question: string,
        mode: 'bfs' | 'dfs' = 'bfs',
        depth: number = 3,
        maxNodes: number = 30,
        options?: QueryGraphOptions
    ) {
        maxNodes = Math.floor(maxNodes);
        const hasSeeds = Boolean(options?.seeds?.length);
        if ((!question.trim() && !hasSeeds) || maxNodes <= 0) {
            return { question, mode, depth, seedNodes: [], nodes: [], links: [] };
        }
        const snap = this.getSnapshot();
        const { exported, nodeById, labelTokensById, docNodeIds } = snap.getQueryStructures();
        const prefix = normalizeScopePrefix(options?.pathPrefix);
        const excludes = (options?.excludePaths || []).map(normalizeScopePrefix).filter(Boolean);
        const demoteDocs = options?.demoteDocs ?? true;

        const seeds: ExportedNode[] = [];
        const seenSeedIds = new Set<string>();
        const seenSeedLabels = new Set<string>();

        // Graphify 0.9.120: 명시적 `seeds` 인수가 있으면 우선 시드로 해석한다.
        for (const seedQuery of options?.seeds || []) {
            if (seeds.length >= maxNodes) break;
            const resolved = this.resolveExportedNode(exported.nodes, nodeById, seedQuery);
            if (!resolved || seenSeedIds.has(resolved.id)) continue;
            if (!this.exportedNodeAllowed(resolved, prefix, excludes)) continue;
            seenSeedIds.add(resolved.id);
            seenSeedLabels.add(resolved.norm_label);
            seeds.push(resolved);
        }

        if (question.trim() && seeds.length < maxNodes) {
            const rawTokens = Array.from(new Set(tokenizeSearch(question)));
            const filteredTokens = rawTokens.filter(t => !QUERY_STOPWORDS.has(t));
            const terms = filteredTokens.length > 0 ? filteredTokens : rawTokens;
            const qFull = question.toLowerCase().trim();
            const totalNodes = Math.max(1, exported.nodes.length);

            const idf = new Map<string, number>();
            for (const term of terms) {
                let df = 0;
                for (const node of exported.nodes) {
                    if (node.norm_label.includes(term) || node.id.toLowerCase().includes(term)) df++;
                }
                idf.set(term, Math.log(1 + totalNodes / (1 + df)));
            }

            const bestByTerm = new Map<string, { score: number; node: ExportedNode }>();
            const scored: Array<{ node: ExportedNode; score: number }> = [];
            for (const node of exported.nodes) {
                if (!this.exportedNodeAllowed(node, prefix, excludes)) continue;
                let score = 0;
                const label = node.norm_label;
                const labelTokens = labelTokensById.get(node.id) || [];
                const id = node.id.toLowerCase();
                if (label === qFull || id === qFull || id.endsWith(`::${qFull}`)) score += 200;
                else if (label.startsWith(qFull)) score += 100;
                else if (label.includes(qFull) || id.includes(qFull)) score += 50;

                let matchedTerms = 0;
                for (const term of terms) {
                    const w = idf.get(term) ?? 1;
                    let termScore = 0;
                    if (label === term) {
                        termScore = 60 * w;
                        matchedTerms++;
                    } else if (labelTokens.includes(term) || label.startsWith(term)) {
                        termScore = 30 * w;
                        matchedTerms++;
                    } else if (label.includes(term)) {
                        termScore = 15 * w;
                        matchedTerms++;
                    } else if (id.includes(term)) {
                        termScore = 6 * w;
                    }
                    score += termScore;
                    if (termScore > 0) {
                        const prev = bestByTerm.get(term);
                        if (!prev || termScore > prev.score) {
                            bestByTerm.set(term, { score: termScore, node });
                        }
                    }
                }
                if (terms.length > 1 && matchedTerms > 1) {
                    score *= 1 + (matchedTerms / terms.length);
                }
                // Graphify 0.9.118: 문서·설정 노드가 코드 심볼보다 시드를 독점하지 않도록 감점한다.
                if (demoteDocs && score > 0 && docNodeIds.has(node.id)) {
                    score *= 0.25;
                }
                if (score > 0) scored.push({ node, score });
            }
            scored.sort((a, b) => b.score - a.score || a.node.id.localeCompare(b.node.id));

            for (const item of scored) {
                if (seeds.length >= Math.min(5, maxNodes)) break;
                if (seenSeedIds.has(item.node.id) || seenSeedLabels.has(item.node.norm_label)) continue;
                seenSeedIds.add(item.node.id);
                seenSeedLabels.add(item.node.norm_label);
                seeds.push(item.node);
            }
            // 다중 키워드 질의 시 각 핵심어가 최소 1개 시드를 갖도록 보장(#1445)
            for (const { node } of bestByTerm.values()) {
                if (seeds.length >= Math.min(6, maxNodes)) break;
                if (!seenSeedIds.has(node.id) && !seenSeedLabels.has(node.norm_label)) {
                    seenSeedIds.add(node.id);
                    seenSeedLabels.add(node.norm_label);
                    seeds.push(node);
                }
            }
        }

        const adj = snap.getAdjacency(true);
        const visited = new Set<string>(seeds.map(s => s.id));
        const frontier: Array<{ id: string; d: number }> = seeds.map(s => ({ id: s.id, d: 0 }));
        let head = 0;

        // BFS는 앞쪽 원소를 매번 이동하지 않고 읽기 위치만 전진시키며, 범위 외 노드는 시드·브릿지 모두 차단한다(#5598).
        while ((mode === 'dfs' ? frontier.length > 0 : head < frontier.length) && visited.size < maxNodes) {
            const current = mode === 'dfs' ? frontier.pop()! : frontier[head++];
            if (current.d >= depth) continue;
            for (const edge of adj.get(current.id) || []) {
                if (visited.has(edge.next)) continue;
                const nbNode = nodeById.get(edge.next);
                if (!nbNode || !this.exportedNodeAllowed(nbNode, prefix, excludes)) continue;
                visited.add(edge.next);
                frontier.push({ id: edge.next, d: current.d + 1 });
                if (visited.size >= maxNodes) break;
            }
        }

        const subNodes: CompactQueryNode[] = [];
        for (const id of visited) {
            const n = nodeById.get(id);
            if (!n) continue;
            subNodes.push({
                id: n.id,
                label: n.label,
                kind: n.kind,
                source_file: n.source_file,
                source_location: n.source_location,
                community: n.community,
                community_name: n.community_name,
                ...(n.external ? { external: true } : {})
            });
        }
        const subLinks: CompactQueryLink[] = [];
        for (const l of exported.links) {
            if (!visited.has(l.source) || !visited.has(l.target)) continue;
            subLinks.push({
                source: l.source,
                target: l.target,
                relation: l.relation,
                confidence: l.confidence,
                confidence_score: l.confidence_score,
                source_location: l.source_location,
                ...(l.weight && l.weight > 1 ? { weight: l.weight } : {})
            });
        }
        return {
            question,
            mode,
            depth,
            seedNodes: seeds.map(s => s.id),
            nodes: subNodes,
            links: subLinks
        };
    }

    /** 두 심볼·파일 사이의 최단 연결 경로(정확 ID 우선·의미 연결 우선 BFS, 필요 시 contains 폴백)를 탐색한다. */
    public findShortestPath(
        sourceQuery: string,
        targetQuery: string,
        maxHops: number = 8,
        options?: { excludePaths?: string[]; pathPrefix?: string }
    ) {
        const snap = this.getSnapshot();
        const { exported, nodeById } = snap.getQueryStructures();
        const srcNode = this.resolveExportedNode(exported.nodes, nodeById, sourceQuery);
        const tgtNode = this.resolveExportedNode(exported.nodes, nodeById, targetQuery);
        if (!srcNode || !tgtNode) {
            return { found: false, hops: -1, source: srcNode?.id || sourceQuery, target: tgtNode?.id || targetQuery, pathNodes: [], pathLinks: [] };
        }
        if (srcNode.id === tgtNode.id) {
            return { found: true, hops: 0, source: srcNode.id, target: tgtNode.id, pathNodes: [srcNode.id], pathLinks: [] };
        }

        const prefix = normalizeScopePrefix(options?.pathPrefix);
        const excludes = (options?.excludePaths || []).map(normalizeScopePrefix).filter(Boolean);
        const hasScope = Boolean(prefix || excludes.length > 0);

        const runBfs = (includeContains: boolean) => {
            const adj = snap.getAdjacency(includeContains);
            const queue: string[] = [srcNode.id];
            const prev = new Map<string, { from: string; link: ExportedLink }>();
            const dist = new Map<string, number>([[srcNode.id, 0]]);
            // Graphify 0.9.99: 길이가 같은 경로 중 가장 약한 간선의 신뢰도가 높은(보수적) 경로를 고른다.
            const bott = new Map<string, number>([[srcNode.id, Infinity]]);

            for (let head = 0; head < queue.length; head++) {
                const cur = queue[head];
                const d = dist.get(cur)!;
                if (cur === tgtNode.id) break;
                if (d >= maxHops) continue;

                for (const edge of adj.get(cur) || []) {
                    if (hasScope && edge.next !== tgtNode.id) {
                        const nbNode = nodeById.get(edge.next);
                        if (!nbNode || !this.exportedNodeAllowed(nbNode, prefix, excludes)) continue;
                    }
                    const b = Math.min(bott.get(cur)!, edge.link.confidence_score);
                    if (!dist.has(edge.next)) {
                        dist.set(edge.next, d + 1);
                        bott.set(edge.next, b);
                        prev.set(edge.next, { from: cur, link: edge.link });
                        queue.push(edge.next);
                    } else if (dist.get(edge.next) === d + 1 && b > bott.get(edge.next)!) {
                        bott.set(edge.next, b);
                        prev.set(edge.next, { from: cur, link: edge.link });
                    }
                }
            }
            return { dist, prev };
        };

        // 파일 노드 자체가 출발/도착이 아닌 경우 의미적(호출·참조·상속·메서드·임포트) 경로를 먼저 탐색한다.
        const endpointsAreFiles = srcNode.kind === 'file' || tgtNode.kind === 'file';
        let searchResult = !endpointsAreFiles ? runBfs(false) : runBfs(true);
        if (!searchResult.dist.has(tgtNode.id) && !endpointsAreFiles) {
            searchResult = runBfs(true);
        }

        const { dist, prev } = searchResult;
        if (!dist.has(tgtNode.id)) {
            return { found: false, hops: -1, source: srcNode.id, target: tgtNode.id, pathNodes: [], pathLinks: [] };
        }

        const pathNodes: string[] = [tgtNode.id];
        const pathLinks: ExportedLink[] = [];
        let cur = tgtNode.id;
        while (cur !== srcNode.id) {
            const step = prev.get(cur)!;
            pathLinks.unshift(step.link);
            pathNodes.unshift(step.from);
            cur = step.from;
        }
        return {
            found: true,
            hops: pathLinks.length,
            source: srcNode.id,
            target: tgtNode.id,
            pathNodes,
            pathLinks,
            // Graphify 0.9.98: 경로 전체 신뢰도는 가장 약한 구간 기준이다.
            pathConfidence: pathLinks.reduce((m, l) => Math.min(m, l.confidence_score), 1)
        };
    }

    /** 프로젝트(또는 지정 서브경로)의 심볼·관계·서브프로젝트·순환 통계를 요약한다. */
    public getProjectOverview(options?: { pathPrefix?: string }) {
        const snap = this.getSnapshot();
        const data = snap.data;
        const exported = snap.getExported();
        const prefix = normalizeScopePrefix(options?.pathPrefix);

        if (!prefix) {
            const symbolKinds: Record<string, number> = {};
            for (const id in data.symbols) {
                const kind = data.symbols[id].kind;
                symbolKinds[kind] = (symbolKinds[kind] || 0) + 1;
            }
            return {
                totalFiles: snap.filesList.length,
                totalSymbols: snap.symbolCount,
                totalRelations: snap.relationCount,
                communitiesCount: exported.communities.length,
                importCyclesCount: exported.importCycles.length,
                subprojectsCount: exported.subprojects.length,
                subprojects: exported.subprojects,
                crossProjectLinks: exported.crossProjectLinks.slice(0, 15),
                topGodNodes: exported.godNodes.slice(0, 5),
                symbolKinds
            };
        }

        const scopedFiles = snap.filesList.filter(f => this.fileInScope(f, snap.root, prefix, []));
        const symbolKinds: Record<string, number> = {};
        let scopedSymbols = 0;
        for (const id in data.symbols) {
            const sym = data.symbols[id];
            if (!this.fileInScope(sym.filePath, snap.root, prefix, [])) continue;
            scopedSymbols++;
            symbolKinds[sym.kind] = (symbolKinds[sym.kind] || 0) + 1;
        }
        let scopedRelations = 0;
        for (const id in data.relations) {
            const srcFile = data.relations[id].sourceId.split('::')[0];
            if (this.fileInScope(srcFile, snap.root, prefix, [])) scopedRelations++;
        }
        const scopedComms = exported.communities.filter(c => c.files.some(f => matchesScope(f, prefix, [])));
        const scopedCycles = exported.importCycles.filter(c => c.some(f => matchesScope(f, prefix, [])));

        return {
            pathPrefix: prefix,
            totalFiles: scopedFiles.length,
            totalSymbols: scopedSymbols,
            totalRelations: scopedRelations,
            communitiesCount: scopedComms.length,
            importCyclesCount: scopedCycles.length,
            topGodNodes: this.getGodNodes(5, { pathPrefix: prefix }),
            symbolKinds
        };
    }
}
