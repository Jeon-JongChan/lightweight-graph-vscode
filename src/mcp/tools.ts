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

interface SelectionIssue {
    input: string;
    reason: 'not_found' | 'ambiguous' | 'node_budget';
    candidates?: string[];
    candidateCount?: number;
}

type Selection = { node: ExportedNode; issue?: never } | { issue: SelectionIssue; node?: never };
const MAX_SEEDS = 32;

type NodeGroup = ExportedNode | ExportedNode[];
type QueryIndex = ReturnType<typeof buildQueryIndex>;

/** 조회할 때마다 전체 그래프를 복제하지 않고, 현재 내보내기 스냅샷당 하나의 색인을 만든다. */
function buildQueryIndex(nodes: ExportedNode[], links: ExportedLink[], root: string) {
    const ids = new Map<string, ExportedNode>();
    const foldedIds = new Map<string, NodeGroup>();
    const labels = new Map<string, NodeGroup>();
    const foldedLabels = new Map<string, NodeGroup>();
    // 한 노드만 일치하는 일반 키는 배열을 할당하지 않는다.
    function group(map: Map<string, NodeGroup>, key: string, node: ExportedNode) {
        const prior = map.get(key);
        if (Array.isArray(prior)) prior.push(node);
        else map.set(key, prior ? [prior, node] : node);
    }
    for (const n of nodes) {
        ids.set(n.id, n);
        group(foldedIds, n.id.toLowerCase(), n);
        group(labels, n.label, n);
        group(foldedLabels, n.label.toLowerCase(), n);
    }
    // BFS/DFS, 최단 경로, 출력 링크 조회가 같은 링크 위치 색인을 사용한다.
    // 링크 자체는 내보내기 그래프의 단일 객체를 참조하며 두번째 그래프를 만들지 않는다.
    const incident = new Map<string, number[]>();
    function attach(id: string, index: number) {
        const list = incident.get(id);
        if (list) list.push(index); else incident.set(id, [index]);
    }
    for (let i = 0; i < links.length; i++) {
        const link = links[i];
        if (ids.has(link.source) && ids.has(link.target)) {
            attach(link.source, i);
            if (link.source !== link.target) attach(link.target, i);
        }
    }
    const prefix = root.replace(/\\/g, '/').replace(/\/$/, '') + '/';
    function select(input: string, legacyPath = false): Selection {
        const missing: Selection = { issue: { input, reason: 'not_found' } };
        let key = input.trim().replace(/\\/g, '/');
        if (!key || key.split('::')[0].split('/').includes('..')) return missing;
        const absolute = /^(?:\/|[A-Za-z]:\/)/.test(key);
        if (absolute) {
            // portableId()는 외부 경로를 basename으로 축약한다. 절대 경로 조회는 축약·접미사·case-fold 모두 금지한다.
            const within = process.platform === 'win32' ? key.toLowerCase().startsWith(prefix.toLowerCase()) : key.startsWith(prefix);
            if (!root || !within) return missing;
            key = key.slice(prefix.length);
        } else if (key.startsWith('./')) key = key.slice(2);
        const exact = ids.get(key);
        if (exact) return { node: exact };
        if (absolute) return missing;
        function pick(rows: NodeGroup | undefined): Selection {
            if (!rows || Array.isArray(rows) && rows.length === 0) return missing;
            if (!Array.isArray(rows)) return { node: rows };
            if (rows.length === 1) return { node: rows[0] };
            return { issue: { input, reason: 'ambiguous', candidateCount: rows.length,
                candidates: rows.map(n => n.id).sort().slice(0, 8) } };
        }
        if (!legacyPath) return key.includes('/') || key.includes('::') ? missing : pick(labels.get(key));
        const lower = key.toLowerCase();
        const folded = foldedIds.get(lower);
        if (folded) return pick(folded);
        if (key.includes('/') || key.includes('::')) {
            // 기존 상대 경로 suffix를 복원하되 단일 후보만 허용한다. 긴 경로의 모든 suffix를 저장하지 않는다.
            const exactSuffix = nodes.filter(n => n.id.endsWith('/' + key) || n.id.endsWith('::' + key));
            if (exactSuffix.length) return pick(exactSuffix);
            return pick(nodes.filter(n => {
                const id = n.id.toLowerCase();
                return id.endsWith('/' + lower) || id.endsWith('::' + lower);
            }));
        }
        const label = labels.get(key) ?? foldedLabels.get(lower);
        if (label) return pick(label);
        return pick(nodes.filter(n => n.id.toLowerCase().includes(lower)));
    }
    return { ids, incident, select };
}

/** 코드 그래프에 대한 심볼 검색·호출 추적·서브그래프 탐색·구조 분석 도구를 제공한다. */
export class GraphTools {
    private cachedExport: {
        data: GraphData;
        symbols: GraphData['symbols'];
        relations: GraphData['relations'];
        symbolCount: number;
        relationCount: number;
        root: string;
        exported: ReturnType<typeof buildExportedGraph>;
        queryIndex?: QueryIndex;
    } | null = null;

    /** 그래프 데이터 공급자와 선택적 루트 경로를 연결한다. */
    constructor(private getGraphData: () => GraphData, private getWorkspaceRoot: () => string = () => '',
        private readonly immutableSnapshots = false) {}

    /** 동일한 그래프 스냅샷과 루트에 대해 내보내기 그래프(커뮤니티·핵심 노드 등)를 캐시해 재사용한다. */
    private getExportedGraph() {
        const data = this.getGraphData();
        const root = this.getWorkspaceRoot();
        const symbolCount = this.immutableSnapshots ? 0 : Object.keys(data.symbols).length;
        const relationCount = this.immutableSnapshots ? 0 : Object.keys(data.relations).length;
        if (
            this.cachedExport &&
            this.cachedExport.data === data &&
            this.cachedExport.symbols === data.symbols &&
            this.cachedExport.relations === data.relations &&
            this.cachedExport.symbolCount === symbolCount &&
            this.cachedExport.relationCount === relationCount &&
            this.cachedExport.root === root
        ) {
            return this.cachedExport.exported;
        }
        const exported = buildExportedGraph(data, root);
        this.cachedExport = { data, symbols: data.symbols, relations: data.relations, symbolCount, relationCount, root, exported };
        return exported;
    }

    /** getExportedGraph의 기존 무효화 조건과 함께 색인을 교체한다. 이전 스냅샷을 보존하지 않는다. */
    private getQueryIndex(exported: ReturnType<typeof buildExportedGraph>): QueryIndex {
        const cache = this.cachedExport!;
        return cache.queryIndex ??= buildQueryIndex(exported.nodes, exported.links, cache.root);
    }

    /** 이름이나 식별자 패턴으로 심볼을 검색하고 일치도 순으로 반환한다. */
    public searchSymbols(query: string, maxNodes: number = 30): SymbolInfo[] {
        const data = this.getGraphData();
        const lowerQuery = query.toLowerCase().trim();
        const scored: Array<{ score: number; sym: SymbolInfo }> = [];

        for (const id in data.symbols) {
            const sym = data.symbols[id];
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
        const data = this.getGraphData();
        if (Object.prototype.hasOwnProperty.call(data.symbols, symbolName)) {
            return data.symbols[symbolName];
        }
        const trimmed = symbolName.trim();
        if (!trimmed) return null;
        const norm = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
        const root = this.getWorkspaceRoot();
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
        if (suffixMatches.length === 1) {
            return suffixMatches[0][1];
        }
        if (suffixMatches.length > 1) {
            return null;
        }

        // 3단계: 경로 구분자가 없는 단순 이름 일치 (유일한 1개일 때만 허용)
        if (!norm.includes('/') && !norm.includes('::')) {
            const nameMatches = entries.filter(([, sym]) => sym.name === trimmed);
            if (nameMatches.length === 1) {
                return nameMatches[0][1];
            }
        }
        return null;
    }

    /** 정확한 절대·상대 경로를 우선하고, 접미사 경로는 유일할 때만 파일 경로를 선택한다. */
    private resolveFilePath(target: string, files: string[]): string | undefined {
        const trimmed = target.trim();
        if (!trimmed) return undefined;
        const normTarget = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
        const root = this.getWorkspaceRoot();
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
    public getDependencies(target: string): Relation[] {
        const data = this.getGraphData();
        const results: Relation[] = [];
        const targetSym = this.getSymbolInfo(target);
        const allFiles = data.files?.length ? data.files : Object.values(data.symbols).map(symbol => symbol.filePath);
        const matchedFile = this.resolveFilePath(target, allFiles);
        if (!targetSym && !matchedFile) return results;

        for (const id in data.relations) {
            if (!Object.prototype.hasOwnProperty.call(data.relations, id)) continue;
            const rel = data.relations[id];
            if (matchedFile ? rel.sourceId === matchedFile || rel.sourceId.startsWith(`${matchedFile}::`)
                : rel.sourceId === targetSym!.id || rel.sourceId === targetSym!.filePath) {
                results.push(rel);
            }
        }
        return results;
    }

    /** 대상 심볼을 호출하는 모든 관계를 반환한다. */
    public getCallers(target: string): Relation[] {
        const data = this.getGraphData();
        const results: Relation[] = [];
        const targetSym = this.getSymbolInfo(target);
        const targetName = targetSym ? targetSym.name : target.split('::').pop() || target;

        for (const id in data.relations) {
            const rel = data.relations[id];
            if (rel.kind === 'call' && (
                rel.targetId === target ||
                (targetSym && rel.targetId === targetSym.id) ||
                (!target.includes('::') && (rel.targetId.endsWith(`::${target}`) || rel.targetId === `unknown::${targetName}`))
            )) {
                results.push(rel);
            }
        }
        return results;
    }

    /** 대상 심볼이 호출하는 모든 함수 관계를 반환한다. */
    public getCallees(target: string): Relation[] {
        const data = this.getGraphData();
        const results: Relation[] = [];
        const targetSym = this.getSymbolInfo(target);
        if (!targetSym) return results;

        for (const id in data.relations) {
            const rel = data.relations[id];
            if (rel.kind === 'call' && rel.sourceId === targetSym.id) {
                results.push(rel);
            }
        }
        return results;
    }

    /** 대상 심볼(클래스 멤버·오버라이드 메서드·타입 참조 포함) 변경 시 직·간접적으로 영향받는 상위 심볼을 최대 깊이까지 추적한다. */
    public getImpact(target: string, maxDepth: number = 3): SymbolInfo[] {
        const data = this.getGraphData();
        const impact: SymbolInfo[] = [];
        const visited = new Set<string>();
        const incoming = new Map<string, Relation[]>();
        const supertypes = new Map<string, string[]>();
        for (const relation of Object.values(data.relations)) {
            if (!['call', 'inherit', 'implement', 'reference'].includes(relation.kind)) continue;
            const edges = incoming.get(relation.targetId) || [];
            edges.push(relation);
            incoming.set(relation.targetId, edges);
            if (['inherit', 'implement'].includes(relation.kind) && data.symbols[relation.targetId]) {
                const parents = supertypes.get(relation.sourceId) || [];
                parents.push(relation.targetId);
                supertypes.set(relation.sourceId, parents);
            }
        }
        const startSym = this.getSymbolInfo(target);
        const queue: Array<{ targetKey: string; depth: number }> = [
            { targetKey: startSym ? startSym.id : target, depth: 0 }
        ];
        if (startSym) {
            visited.add(startSym.id);
            // 클래스나 인터페이스가 대상이면 소속 메서드·프로퍼티(depth 0 시드)에 대한 호출자도 변경 영향 범위에 포함한다(#1669).
            if (startSym.kind === 'class' || startSym.kind === 'interface') {
                const memberPrefix = `${startSym.id}::`;
                for (const symId in data.symbols) {
                    if (symId.startsWith(memberPrefix) && !visited.has(symId)) {
                        visited.add(symId);
                        queue.push({ targetKey: symId, depth: 0 });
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
                for (const parent of supertypes.get(owners[head]) || []) {
                    if (seen.has(parent)) continue;
                    seen.add(parent);
                    owners.push(parent);
                    const superMethodId = `${parent}::${sym.name}`;
                    if (data.symbols[superMethodId]) results.push(superMethodId);
                }
            }
            return results;
        };

        for (let head = 0; head < queue.length; head++) {
            const { targetKey, depth } = queue[head];
            if (depth >= maxDepth) continue;

            const targets = [targetKey];
            for (const superMethodId of findOverriddenSuperMethods(targetKey)) {
                if (!visited.has(superMethodId)) {
                    visited.add(superMethodId);
                    targets.push(superMethodId);
                }
            }

            const edges = targets.flatMap(id => incoming.get(id) || []);
            // 심볼을 찾지 못한 짧은 이름 요청만 접미사 후보를 허용한다.
            const candidates = !startSym && !targetKey.includes('::')
                ? [...incoming.entries()].filter(([id]) => id.endsWith(`::${targetKey}`)).flatMap(([, relations]) => relations).concat(edges) : edges;
            for (const rel of candidates) {
                if (data.symbols[rel.sourceId] && !visited.has(rel.sourceId)) {
                    visited.add(rel.sourceId);
                    impact.push(data.symbols[rel.sourceId]);
                    queue.push({ targetKey: rel.sourceId, depth: depth + 1 });
                }
            }
        }
        return impact;
    }

    /** 가장 연결이 많은 핵심 추상화 심볼(God Nodes) 상위 목록을 반환한다. */
    public getGodNodes(topN: number = 10): GodNodeInfo[] {
        const exported = this.getExportedGraph();
        return exported.godNodes.slice(0, topN);
    }

    /** 탐지된 커뮤니티 요약과 특정 커뮤니티의 소속 노드를 반환한다. */
    public getCommunities(communityId?: number) {
        const exported = this.getExportedGraph();
        if (communityId !== undefined) {
            const community = exported.communities.find(c => c.id === communityId) || null;
            const members = exported.nodes.filter(n => n.community === communityId);
            return {
                totalCommunities: exported.communities.length,
                communities: community ? [community] : [],
                members
            };
        }
        return {
            totalCommunities: exported.communities.length,
            communities: exported.communities
        };
    }

    /** 기존 자연어 순위 계산은 명시 시드가 없는 질의에만 적용한다. */
    private keywordSeeds(question: string, maxNodes: number, nodes: ExportedNode[]): ExportedNode[] {
        const rawTokens = Array.from(new Set(tokenizeSearch(question)));
        const filteredTokens = rawTokens.filter(t => !QUERY_STOPWORDS.has(t));
        const terms = filteredTokens.length > 0 ? filteredTokens : rawTokens;
        const qFull = question.toLowerCase().trim();
        const totalNodes = Math.max(1, nodes.length);

        // 희귀 식별자에 높은 가중치를 부여하기 위한 IDF 계산
        const idf = new Map<string, number>();
        for (const term of terms) {
            let df = 0;
            for (const node of nodes) {
                if (node.norm_label.includes(term) || node.id.toLowerCase().includes(term)) df++;
            }
            idf.set(term, Math.log(1 + totalNodes / (1 + df)));
        }

        const bestByTerm = new Map<string, { score: number; node: ExportedNode }>();
        const scored = nodes.map(node => {
            let score = 0;
            const label = node.norm_label;
            const labelTokens = tokenizeSearch(node.label);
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
            return { node, score };
        }).filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.node.id.localeCompare(b.node.id));

        const seeds: ExportedNode[] = [];
        const seenSeedIds = new Set<string>();
        const seenSeedLabels = new Set<string>();
        for (const item of scored) {
            if (seeds.length >= Math.min(5, maxNodes)) break;
            if (seenSeedLabels.has(item.node.norm_label)) continue;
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

        return seeds;
    }

    /** 명시한 시드는 순서를 유지하며, 찾지 못한 시드를 키워드 추측으로 대체하지 않는다. */
    public queryGraph(question: string, mode: 'bfs' | 'dfs' = 'bfs', depth: number = 3,
        maxNodes: number = 30, seedInputs?: string[]) {
        maxNodes = Math.floor(maxNodes);
        const empty = { question, mode, depth, seedNodes: [], nodes: [], links: [] };
        if ((!question.trim() && !seedInputs?.length) || maxNodes <= 0) return empty;
        const exported = this.getExportedGraph();
        const explicit = Boolean(seedInputs?.length);
        const seedIssues: SelectionIssue[] = [];
        let seeds: ExportedNode[];
        if (explicit) {
            if (seedInputs!.length > MAX_SEEDS || seedInputs!.some(s => !s.trim())) {
                throw new Error('시드는 비어 있지 않은 문자열 1~32개여야 합니다.');
            }
            const select = this.getQueryIndex(exported).select;
            const seen = new Set<string>();
            seeds = [];
            for (const input of new Set(seedInputs)) {
                const result = select(input);
                if (result.issue) { seedIssues.push(result.issue); continue; }
                if (seen.has(result.node.id)) continue;
                seen.add(result.node.id);
                if (seeds.length >= maxNodes) seedIssues.push({ input, reason: 'node_budget' });
                else seeds.push(result.node);
            }
            if (!seeds.length) return { ...empty, seedIssues };
        } else {
            seeds = this.keywordSeeds(question, maxNodes, exported.nodes);
        }
        const { ids: nodeById, incident } = this.getQueryIndex(exported);

        const visited = new Set<string>(seeds.map(s => s.id));
        const frontier: Array<{ id: string; d: number }> = seeds.map(s => ({ id: s.id, d: 0 }));
        let head = 0;

        // BFS는 앞쪽 원소를 매번 이동하지 않고 읽기 위치만 전진시킨다.
        while ((mode === 'dfs' ? frontier.length > 0 : head < frontier.length) && visited.size < maxNodes) {
            const current = mode === 'dfs' ? frontier.pop()! : frontier[head++];
            if (current.d >= depth) continue;
            for (const index of incident.get(current.id) || []) {
                const edge = exported.links[index];
                const nb = edge.source === current.id ? edge.target : edge.source;
                if (!visited.has(nb)) {
                    visited.add(nb);
                    frontier.push({ id: nb, d: current.d + 1 });
                    if (visited.size >= maxNodes) break;
                }
            }
        }

        const subNodes = [...visited].map(id => nodeById.get(id)!).filter(Boolean);
        const selectedLinks = new Set<number>();
        for (const id of visited) {
            for (const index of incident.get(id) || []) {
                const link = exported.links[index];
                if (visited.has(link.source) && visited.has(link.target)) selectedLinks.add(index);
            }
        }
        // 전역 링크 순서를 유지하여 수정 전 JSON 결과와 비교 가능하게 한다.
        const subLinks = [...selectedLinks].sort((a, b) => a - b).map(i => exported.links[i]);
        return {
            question,
            mode,
            depth,
            seedNodes: seeds.map(s => s.id),
            nodes: subNodes,
            ...(explicit ? { seedIssues } : {}),
            links: subLinks
        };
    }

    /** 두 심볼·파일 사이의 최단 연결 경로(의미 연결 우선 BFS, 필요 시 구조적 contains 폴백)를 탐색한다. */
    public findShortestPath(sourceQuery: string, targetQuery: string, maxHops: number = 8) {
        const exported = this.getExportedGraph();
        const { select, incident } = this.getQueryIndex(exported);
        const src = select(sourceQuery, true), tgt = select(targetQuery, true);
        const srcNode = src.node, tgtNode = tgt.node;
        if (!srcNode || !tgtNode) {
            return { found: false, hops: -1, source: srcNode?.id || sourceQuery, target: tgtNode?.id || targetQuery,
                pathNodes: [], pathLinks: [], endpointIssues: {
                    ...(src.issue ? { source: src.issue } : {}), ...(tgt.issue ? { target: tgt.issue } : {})
                } };
        }
        if (srcNode.id === tgtNode.id) {
            return { found: true, hops: 0, source: srcNode.id, target: tgtNode.id, pathNodes: [srcNode.id], pathLinks: [] };
        }

        const runBfs = (includeContains: boolean) => {
            const queue: string[] = [srcNode.id];
            const prev = new Map<string, { from: string; link: ExportedLink }>();
            const dist = new Map<string, number>([[srcNode.id, 0]]);

            for (let head = 0; head < queue.length; head++) {
                const cur = queue[head];
                const d = dist.get(cur)!;
                if (cur === tgtNode.id) break;
                if (d >= maxHops) continue;

                for (const index of incident.get(cur) || []) {
                    const link = exported.links[index];
                    if (!includeContains && link.relation === 'contains') continue;
                    const next = link.source === cur ? link.target : link.source;
                    if (!dist.has(next)) {
                        dist.set(next, d + 1);
                        prev.set(next, { from: cur, link });
                        queue.push(next);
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
            pathLinks
        };
    }

    /** 프로젝트의 전체 심볼·관계·커뮤니티·핵심 노드 통계를 요약한다. */
    public getProjectOverview(): any {
        const data = this.getGraphData();
        const exported = this.getExportedGraph();
        const stats = {
            totalFiles: new Set(data.files || Object.values(data.symbols).map(s => s.filePath)).size,
            totalSymbols: Object.keys(data.symbols).length,
            totalRelations: Object.keys(data.relations).length,
            communitiesCount: exported.communities.length,
            topGodNodes: exported.godNodes.slice(0, 5),
            symbolKinds: {} as Record<string, number>
        };

        for (const id in data.symbols) {
            const kind = data.symbols[id].kind;
            stats.symbolKinds[kind] = (stats.symbolKinds[kind] || 0) + 1;
        }

        return stats;
    }
}
