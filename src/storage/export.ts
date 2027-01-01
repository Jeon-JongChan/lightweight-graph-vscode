import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { GraphData } from '../common/types';
import { GraphWorkspaceStore, writeFileAtomic } from './cache';
import { CrossProjectLinkSummary } from './html-template';
import { writeGraphHtmlBundle } from './html-export';

/** 내보낼 그래프 노드의 표준 구조이다. */
export interface ExportedNode {
    id: string;
    label: string;
    norm_label: string;
    file_type: 'code' | 'concept';
    source_file: string;
    source_location: string;
    kind: string;
    community: number;
    community_name: string;
    external?: boolean;
    type?: string;
}

/** 내보낼 그래프 링크의 표준 구조이다. */
export interface ExportedLink {
    source: string;
    target: string;
    key: string;
    relation: string;
    confidence: 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS';
    confidence_score: number;
    certainty: string;
    source_file: string;
    source_location: string;
    weight?: number;
}

/** 커뮤니티 요약 정보이다. */
export interface CommunitySummary {
    id: number;
    name: string;
    size: number;
    cohesion: number;
    hubSymbol: string;
    files: string[];
    sampleNodes: string[];
}

/** 핵심 노드(God Node) 분석 항목이다. */
export interface GodNodeInfo {
    id: string;
    label: string;
    kind: string;
    source_file: string;
    source_location: string;
    degree: number;
    inDegree: number;
    outDegree: number;
    community: number;
    community_name: string;
}

/** 의외의 연결(Surprising Connection) 분석 항목이다. */
export interface SurprisingConnection {
    source: string;
    target: string;
    relation: string;
    confidence: string;
    confidence_score: number;
    surpriseScore: number;
    reasons: string[];
}

/** 서브프로젝트 단위 구조 요약 정보이다. */
export interface SubprojectSummary {
    id: string;
    name: string;
    rootRel: string;
    fileCount: number;
    symbolCount: number;
    nodeCount: number;
    linkCount: number;
    topHubs: string[];
}

/** 서브프로젝트 감지 결과 집합이다. */
export interface SubprojectDetectionResult {
    nodeToProject: Map<string, string>;
    projectDefs: Map<string, { id: string; name: string; rootRel: string }>;
}

/** 서브프로젝트 경계를 판별하는 표준 매니페스트 파일명 목록이다. */
const PROJECT_MANIFEST_FILES = new Set([
    'package.json', 'pom.xml', 'build.gradle', 'build.gradle.kts',
    'pyproject.toml', 'Cargo.toml', 'go.mod', 'composer.json', 'Gemfile', 'CMakeLists.txt'
]);

/** 매니페스트 탐색에서 제외할 비소스·산출물 디렉터리 이름이다. */
const NON_PROJECT_DIR_NAMES = new Set([
    'node_modules', '.git', '.svn', '.tools', '.graphify', '.metadata',
    'plugins', 'features', 'p2', '.m2', 'bin', 'target', 'build', 'dist', 'out'
]);

const AUTO_SPLIT_NODE_THRESHOLD = 3000;

/** 상대 경로를 중복 없는 파일명용 ASCII 슬러그로 변환한다. */
function createUniqueSlug(raw: string, used: Set<string>): string {
    const base = raw
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'project';
    let candidate = base;
    let seq = 2;
    while (used.has(candidate)) {
        candidate = `${base}-${seq++}`;
    }
    used.add(candidate);
    return candidate;
}

/** 경로에 비소스·IDE 플러그인·빌드 산출물 세그먼트가 포함되었는지 확인한다. */
function hasNonProjectSegment(relDir: string): boolean {
    if (!relDir) return false;
    return relDir.split('/').some(seg => NON_PROJECT_DIR_NAMES.has(seg));
}

/** 파일명이 프로젝트 매니페스트인지 판별한다. */
function isManifestFileName(fileName: string): boolean {
    if (PROJECT_MANIFEST_FILES.has(fileName)) return true;
    const lower = fileName.toLowerCase();
    return lower.endsWith('.csproj') || lower.endsWith('.sln') || lower.endsWith('.fsproj') || lower.endsWith('.vbproj');
}

/** 색인된 파일 목록과 선택적 워크스페이스 루트에서 서브프로젝트 경계를 자동 감지한다. */
export function detectSubprojects(
    workspaceRoot: string,
    projectTitle: string,
    nodes: ExportedNode[]
): SubprojectDetectionResult {
    const sourceFiles = new Set<string>();
    const candidateDirs = new Set<string>(['']);
    const manifestDirs = new Set<string>();

    for (const node of nodes) {
        if (!node.source_file) continue;
        sourceFiles.add(node.source_file);
        const dir = path.posix.dirname(node.source_file);
        const normDir = dir === '.' ? '' : dir;
        if (isManifestFileName(path.posix.basename(node.source_file)) && !hasNonProjectSegment(normDir)) {
            manifestDirs.add(normDir);
        }
        let cur = normDir;
        while (true) {
            if (!candidateDirs.has(cur)) candidateDirs.add(cur);
            else if (cur !== '') break;
            if (!cur) break;
            const parent = path.posix.dirname(cur);
            cur = parent === '.' ? '' : parent;
        }
    }

    if (workspaceRoot && fs.existsSync(workspaceRoot)) {
        for (const relDir of candidateDirs) {
            if (manifestDirs.has(relDir) || hasNonProjectSegment(relDir)) continue;
            const depth = relDir ? relDir.split('/').length : 0;
            if (depth > 5) continue;
            const absDir = relDir ? path.join(workspaceRoot, relDir) : workspaceRoot;
            for (const manifestName of PROJECT_MANIFEST_FILES) {
                if (fs.existsSync(path.join(absDir, manifestName))) {
                    manifestDirs.add(relDir);
                    break;
                }
            }
        }
    }

    const subManifests = [...manifestDirs].filter(d => d !== '').sort((a, b) => b.length - a.length || a.localeCompare(b));
    const rootHasManifest = manifestDirs.has('');
    const topDirs = new Set<string>();
    for (const sf of sourceFiles) {
        const slash = sf.indexOf('/');
        topDirs.add(slash >= 0 ? sf.slice(0, slash) : '');
    }

    const useTopLevelFallback = subManifests.length === 0 && !rootHasManifest && nodes.length > AUTO_SPLIT_NODE_THRESHOLD && topDirs.size > 1;
    if (subManifests.length === 0 && !useTopLevelFallback) {
        const singleId = 'main';
        const defs = new Map<string, { id: string; name: string; rootRel: string }>([
            [singleId, { id: singleId, name: projectTitle || 'project', rootRel: '' }]
        ]);
        const map = new Map<string, string>();
        for (const node of nodes) {
            if (node.source_file) map.set(node.id, singleId);
        }
        return { nodeToProject: map, projectDefs: defs };
    }

    const rawGroupByNode = new Map<string, string>();
    const groupNodesCount = new Map<string, number>();
    for (const node of nodes) {
        if (!node.source_file) continue;
        let groupKey: string;
        if (subManifests.length > 0) {
            const matched = subManifests.find(dir => node.source_file === dir || node.source_file.startsWith(`${dir}/`));
            if (matched) groupKey = matched;
            else {
                const slash = node.source_file.indexOf('/');
                groupKey = slash >= 0 ? node.source_file.slice(0, slash) : '';
            }
        } else {
            const slash = node.source_file.indexOf('/');
            groupKey = slash >= 0 ? node.source_file.slice(0, slash) : '';
        }
        rawGroupByNode.set(node.id, groupKey);
        groupNodesCount.set(groupKey, (groupNodesCount.get(groupKey) || 0) + 1);
    }

    const uniqueKeys = [...groupNodesCount.keys()].sort((a, b) => (groupNodesCount.get(b) || 0) - (groupNodesCount.get(a) || 0) || a.localeCompare(b));
    const baseNameCounts = new Map<string, number>();
    for (const key of uniqueKeys) {
        const base = key ? path.posix.basename(key) : (projectTitle || 'root');
        baseNameCounts.set(base, (baseNameCounts.get(base) || 0) + 1);
    }

    const usedSlugs = new Set<string>();
    const keyToSlug = new Map<string, string>();
    const projectDefs = new Map<string, { id: string; name: string; rootRel: string }>();
    for (const key of uniqueKeys) {
        const base = key ? path.posix.basename(key) : (projectTitle || 'root');
        const displayName = !key
            ? `${projectTitle || 'root'} (루트)`
            : (baseNameCounts.get(base) || 0) > 1 ? key : base;
        const slug = createUniqueSlug(key || projectTitle || 'root', usedSlugs);
        keyToSlug.set(key, slug);
        projectDefs.set(slug, { id: slug, name: displayName, rootRel: key });
    }

    const nodeToProject = new Map<string, string>();
    for (const [nodeId, key] of rawGroupByNode.entries()) {
        nodeToProject.set(nodeId, keyToSlug.get(key)!);
    }
    return { nodeToProject, projectDefs };
}

/** 내부 식별자의 프로젝트 절대 경로를 모든 세그먼트에서 상대 경로로 바꾼다. */
export function portableId(id: string, root: string): string {
    if (!root) return id.replace(/\\/g, '/');
    return id.split('::').map(part => {
        if (path.isAbsolute(part)) {
            const rel = path.relative(root, part).split(path.sep).join('/');
            return rel.startsWith('..') ? path.basename(part) : rel;
        }
        return part.replace(/\\/g, '/');
    }).join('::');
}

/** 검색과 비교를 위해 라벨을 소문자 정규화한다(ASCII 빠른 경로 + 한글 자모 NFC 재조합). */
function normalizeLabel(label: string): string {
    for (let i = 0; i < label.length; i++) {
        if (label.charCodeAt(i) > 0x7f) {
            return label.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase().trim();
        }
    }
    return label.toLowerCase().trim();
}

/** 대상 프로젝트의 현재 Git HEAD 커밋 해시를 구한다. */
function getGitCommit(root: string): string | null {
    try {
        return execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: root,
            encoding: 'utf8',
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore']
        }).trim() || null;
    } catch {
        return null;
    }
}

/** GraphData에서 구조화된 노드·링크·커뮤니티·핵심 노드·지식 공백을 계산한다. */
export function buildExportedGraph(data: GraphData, root: string = '') {
    const nodes = new Map<string, ExportedNode>();
    const links: ExportedLink[] = [];
    const linkByTriple = new Map<string, ExportedLink>();

    // 동일 파일 경로·식별자에 대한 path.relative 반복 호출을 메모이제이션해 대형 그래프 후처리를 가속한다.
    const portableSegmentCache = new Map<string, string>();
    const portableIdCache = new Map<string, string>();
    const toPortable = (id: string): string => {
        const hit = portableIdCache.get(id);
        if (hit !== undefined) return hit;
        let result: string;
        if (!root) {
            result = id.replace(/\\/g, '/');
        } else if (!id.includes('::')) {
            const segHit = portableSegmentCache.get(id);
            if (segHit !== undefined) {
                result = segHit;
            } else {
                if (path.isAbsolute(id)) {
                    const rel = path.relative(root, id).split(path.sep).join('/');
                    result = rel.startsWith('..') ? path.basename(id) : rel;
                } else {
                    result = id.replace(/\\/g, '/');
                }
                portableSegmentCache.set(id, result);
            }
        } else {
            const parts = id.split('::');
            for (let i = 0; i < parts.length; i++) {
                const part = parts[i];
                let mapped = portableSegmentCache.get(part);
                if (mapped === undefined) {
                    if (path.isAbsolute(part)) {
                        const rel = path.relative(root, part).split(path.sep).join('/');
                        mapped = rel.startsWith('..') ? path.basename(part) : rel;
                    } else {
                        mapped = part.replace(/\\/g, '/');
                    }
                    portableSegmentCache.set(part, mapped);
                }
                parts[i] = mapped;
            }
            result = parts.join('::');
        }
        portableIdCache.set(id, result);
        return result;
    };

    const addLink = (link: ExportedLink) => {
        const tripleKey = `${link.source}\0${link.target}\0${link.relation}`;
        const existing = linkByTriple.get(tripleKey);
        if (existing) {
            existing.weight = (existing.weight || 1) + 1;
            if (link.confidence_score > existing.confidence_score) {
                existing.confidence_score = link.confidence_score;
                existing.confidence = link.confidence;
            }
            return;
        }
        link.weight = 1;
        linkByTriple.set(tripleKey, link);
        links.push(link);
    };

    const symbolValues = Object.values(data.symbols);
    const relationValues = Object.values(data.relations);

    // 1. 파일 수준 노드와 심볼 노드를 등록하고 구조적 포함(contains/method) 링크를 생성한다.
    const fileSet = new Set<string>();
    for (const file of data.files || []) fileSet.add(toPortable(file));
    for (const symbol of symbolValues) {
        fileSet.add(toPortable(symbol.filePath));
    }
    for (const rel of relationValues) {
        const sep = rel.sourceId.indexOf('::');
        const srcFile = sep >= 0 ? rel.sourceId.slice(0, sep) : rel.sourceId;
        if (srcFile && !srcFile.startsWith('unknown')) {
            fileSet.add(toPortable(srcFile));
        }
    }

    for (const fileRel of [...fileSet].sort()) {
        const base = path.posix.basename(fileRel);
        nodes.set(fileRel, {
            id: fileRel,
            label: base,
            norm_label: normalizeLabel(base),
            file_type: 'code',
            source_file: fileRel,
            source_location: 'L1',
            kind: 'file',
            community: 0,
            community_name: ''
        });
    }

    const symbolEntries: Array<{ id: string; fileRel: string; kind: string; line: number }> = new Array(symbolValues.length);
    for (let i = 0; i < symbolValues.length; i++) {
        const symbol = symbolValues[i];
        const id = toPortable(symbol.id);
        const fileRel = toPortable(symbol.filePath);
        const startLine = symbol.range.start.line + 1;
        const endLine = symbol.range.end.line + 1;
        const loc = endLine > startLine ? `L${startLine}-L${endLine}` : `L${startLine}`;
        symbolEntries[i] = { id, fileRel, kind: symbol.kind, line: startLine };
        nodes.set(id, {
            id,
            label: symbol.name,
            norm_label: normalizeLabel(symbol.name),
            file_type: 'code',
            source_file: fileRel,
            source_location: loc,
            kind: symbol.kind,
            community: 0,
            community_name: ''
        });
    }

    for (let i = 0; i < symbolEntries.length; i++) {
        const { id, fileRel, kind, line } = symbolEntries[i];
        const lastSep = id.lastIndexOf('::');
        const firstSep = id.indexOf('::');
        const parentId = lastSep > firstSep ? id.slice(0, lastSep) : fileRel;
        const ownerId = nodes.has(parentId) ? parentId : fileRel;
        if (nodes.has(ownerId) && ownerId !== id) {
            const relType = ownerId !== fileRel && (kind === 'method' || kind === 'function') ? 'method' : 'contains';
            addLink({
                source: ownerId,
                target: id,
                key: `${ownerId}::${relType}::${id}`,
                relation: relType,
                confidence: 'EXTRACTED',
                confidence_score: 1.0,
                certainty: 'EXTRACTED',
                source_file: fileRel,
                source_location: `L${line}`
            });
        }
    }

    // 2. 추출·해석된 의미 관계(calls, imports, inherits, implements, references)를 추가한다.
    const relationNames: Record<string, string> = {
        call: 'calls',
        import: 'imports',
        inherit: 'inherits',
        implement: 'implements',
        reference: 'references'
    };

    for (const relation of relationValues) {
        const source = toPortable(relation.sourceId);
        const target = toPortable(relation.targetId);
        // 원본 임포트 사실은 캐시에 유지하고 사용자 코드 투영에서 외부 모듈만 숨긴다.
        if (data.includeExternal === false && relation.kind === 'import' && !nodes.has(target) && !target.startsWith('unknown::')) continue;
        const sep = relation.sourceId.indexOf('::');
        const srcFile = toPortable(sep >= 0 ? relation.sourceId.slice(0, sep) : relation.sourceId);

        if (!nodes.has(source)) {
            const label = source.split('::').pop() || source;
            nodes.set(source, {
                id: source,
                label,
                norm_label: normalizeLabel(label),
                file_type: 'code',
                source_file: nodes.has(srcFile) ? srcFile : '',
                source_location: relation.range ? `L${relation.range.start.line + 1}` : '',
                kind: 'reference',
                community: 0,
                community_name: ''
            });
            if (nodes.has(srcFile) && srcFile !== source) {
                addLink({
                    source: srcFile,
                    target: source,
                    key: `${srcFile}::contains::${source}`,
                    relation: 'contains',
                    confidence: 'EXTRACTED',
                    confidence_score: 1.0,
                    certainty: 'EXTRACTED',
                    source_file: srcFile,
                    source_location: relation.range ? `L${relation.range.start.line + 1}` : 'L1'
                });
            }
        }

        if (!nodes.has(target)) {
            const isUnknown = target.startsWith('unknown::');
            const isExternalImport = relation.kind === 'import' && !isUnknown;
            const label = isUnknown ? target.slice('unknown::'.length) : target;
            nodes.set(target, {
                id: target,
                label,
                norm_label: normalizeLabel(label),
                file_type: isExternalImport ? 'concept' : 'code',
                source_file: '',
                source_location: '',
                kind: isExternalImport ? 'module' : 'reference',
                community: 0,
                community_name: '',
                ...(isExternalImport ? { external: true, type: 'external' } : {})
            });
        }

        const isAmbiguous = relation.targetId.startsWith('unknown::') || relation.certainty === 'UNRESOLVED';
        const confidence = isAmbiguous ? 'AMBIGUOUS' : relation.certainty === 'EXTRACTED' ? 'EXTRACTED' : 'INFERRED';
        const confidence_score = relation.confidenceScore ?? (
            isAmbiguous ? 0.2 : relation.certainty === 'EXTRACTED' ? 1.0 : relation.certainty === 'RESOLVED' ? 0.95 : 0.75
        );

        addLink({
            source,
            target,
            key: toPortable(relation.id),
            relation: relationNames[relation.kind] || relation.kind,
            confidence,
            confidence_score,
            certainty: relation.certainty,
            source_file: nodes.has(srcFile) ? srcFile : '',
            source_location: relation.range ? `L${relation.range.start.line + 1}` : ''
        });
    }

    // 3. 차수(degree) 계산 및 아키텍처 모듈 단위 커뮤니티 탐지를 수행한다.
    const inDegree = new Map<string, number>();
    const outDegree = new Map<string, number>();
    const semanticInDegree = new Map<string, number>();
    const semanticOutDegree = new Map<string, number>();
    const semanticDegree = new Map<string, number>();
    const neighbors = new Map<string, Map<string, number>>();

    for (const id of nodes.keys()) {
        inDegree.set(id, 0);
        outDegree.set(id, 0);
        semanticInDegree.set(id, 0);
        semanticOutDegree.set(id, 0);
        semanticDegree.set(id, 0);
        neighbors.set(id, new Map());
    }

    for (const link of links) {
        outDegree.set(link.source, (outDegree.get(link.source) || 0) + 1);
        inDegree.set(link.target, (inDegree.get(link.target) || 0) + 1);
        if (link.relation !== 'contains') {
            semanticOutDegree.set(link.source, (semanticOutDegree.get(link.source) || 0) + 1);
            semanticInDegree.set(link.target, (semanticInDegree.get(link.target) || 0) + 1);
            semanticDegree.set(link.source, (semanticDegree.get(link.source) || 0) + 1);
            semanticDegree.set(link.target, (semanticDegree.get(link.target) || 0) + 1);
        }
        const targetNode = nodes.get(link.target);
        const isStub = link.target.startsWith('unknown::') || Boolean(targetNode?.external);
        const weight = isStub ? 0.1
            : link.relation === 'contains' ? 0.9
            : link.relation === 'method' ? 1.8
            : link.confidence === 'AMBIGUOUS' ? 0.2 : 2.2;
        const srcMap = neighbors.get(link.source)!;
        const tgtMap = neighbors.get(link.target)!;
        srcMap.set(link.target, (srcMap.get(link.target) || 0) + weight);
        tgtMap.set(link.source, (tgtMap.get(link.source) || 0) + weight);
    }

    // 디렉터리·모듈 결합이 반영되도록 파일 간 의미 연결을 먼저 전파한 뒤 전체 노드를 군집화한다.
    const labels = new Map<string, string>();
    const sortedNodeIds = [...nodes.keys()].sort();
    for (const id of sortedNodeIds) {
        const node = nodes.get(id)!;
        const dirGroup = node.source_file ? path.posix.dirname(node.source_file) : '';
        labels.set(id, dirGroup && dirGroup !== '.' ? dirGroup : (node.source_file || id));
    }

    for (let iter = 0; iter < 8; iter++) {
        let changed = false;
        for (const id of sortedNodeIds) {
            const adj = neighbors.get(id)!;
            if (adj.size === 0) continue;
            const scores = new Map<string, number>();
            for (const [nb, w] of adj.entries()) {
                const nbLabel = labels.get(nb)!;
                scores.set(nbLabel, (scores.get(nbLabel) || 0) + w);
            }
            let bestLabel = labels.get(id)!;
            let bestScore = -1;
            for (const [lbl, sc] of scores) {
                if (sc > bestScore || (sc === bestScore && lbl.localeCompare(bestLabel) < 0)) {
                    bestScore = sc;
                    bestLabel = lbl;
                }
            }
            if (bestLabel !== labels.get(id)) {
                labels.set(id, bestLabel);
                changed = true;
            }
        }
        if (!changed) break;
    }

    const groups = new Map<string, string[]>();
    for (const id of sortedNodeIds) {
        const lbl = labels.get(id)!;
        let list = groups.get(lbl);
        if (!list) {
            list = [];
            groups.set(lbl, list);
        }
        list.push(id);
    }

    // 커뮤니티마다 전체 링크를 반복 순회하지 않고 단일 패스로 고유 무방향 내부 연결 쌍 수를 집계한다(Graphify 0.9.120).
    const internalPairsByLabel = new Map<string, Set<string>>();
    for (const link of links) {
        if (link.source === link.target) continue;
        const srcLabel = labels.get(link.source);
        if (srcLabel === undefined || srcLabel !== labels.get(link.target)) continue;
        let pairSet = internalPairsByLabel.get(srcLabel);
        if (!pairSet) {
            pairSet = new Set<string>();
            internalPairsByLabel.set(srcLabel, pairSet);
        }
        const pairKey = link.source < link.target ? `${link.source}\0${link.target}` : `${link.target}\0${link.source}`;
        pairSet.add(pairKey);
    }

    const sortedGroups = [...groups.values()].sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
    const communities: CommunitySummary[] = [];
    const usedNames = new Map<string, number>();

    sortedGroups.forEach((memberIds, idx) => {
        const internalEdges = memberIds.length > 0 ? (internalPairsByLabel.get(labels.get(memberIds[0])!)?.size || 0) : 0;
        const n = memberIds.length;
        const maxEdges = n <= 1 ? 1 : (n * (n - 1)) / 2;
        const cohesion = n <= 1 ? 1.0 : Math.min(1.0, Math.round((internalEdges / maxEdges) * 100) / 100);

        const primarySymbols = memberIds
            .map(id => nodes.get(id)!)
            .filter(node => ['class', 'interface', 'function', 'module'].includes(node.kind) && !node.external);
        const realSymbols = memberIds
            .map(id => nodes.get(id)!)
            .filter(node => node.kind !== 'file' && node.kind !== 'reference' && node.kind !== 'variable' && !node.external);
        const candidates = primarySymbols.length > 0 ? primarySymbols : (realSymbols.length > 0 ? realSymbols : memberIds.map(id => nodes.get(id)!));
        candidates.sort((a, b) => {
            const degDiff = (semanticDegree.get(b.id) || 0) - (semanticDegree.get(a.id) || 0);
            if (degDiff !== 0) return degDiff;
            const totalDiff = ((inDegree.get(b.id) || 0) + (outDegree.get(b.id) || 0)) - ((inDegree.get(a.id) || 0) + (outDegree.get(a.id) || 0));
            return totalDiff !== 0 ? totalDiff : a.label.localeCompare(b.label);
        });

        const hub = candidates[0];
        const baseName = hub ? hub.label : `커뮤니티 ${idx}`;
        const count = (usedNames.get(baseName) || 0) + 1;
        usedNames.set(baseName, count);
        const commName = count > 1 ? `${baseName} (${idx})` : baseName;

        const files = [...new Set(memberIds.map(id => nodes.get(id)!.source_file).filter(Boolean))].sort();
        for (const id of memberIds) {
            const node = nodes.get(id)!;
            node.community = idx;
            node.community_name = commName;
        }

        communities.push({
            id: idx,
            name: commName,
            size: n,
            cohesion,
            hubSymbol: hub ? hub.id : '',
            files,
            sampleNodes: candidates.slice(0, 8).map(c => c.label)
        });
    });

    // 4. God Nodes(핵심 추상화 노드): Graphify와 동일하게 클래스·인터페이스·최상위 함수를 우선하며 고유 의미 연결 수로 순위를 매긴다.
    const allRealSymbolNodes = [...nodes.values()]
        .filter(node => node.kind !== 'file' && node.kind !== 'reference' && node.kind !== 'variable' && !node.external && !node.id.startsWith('unknown::'));
    const topLevelAbstractions = allRealSymbolNodes.filter(node => node.kind !== 'method' && node.id.split('::').length <= 2);
    const godPool = topLevelAbstractions.length >= 5 ? topLevelAbstractions : allRealSymbolNodes;

    const godNodes: GodNodeInfo[] = godPool
        .map(node => {
            const inDeg = semanticInDegree.get(node.id) || 0;
            const outDeg = semanticOutDegree.get(node.id) || 0;
            return {
                id: node.id,
                label: node.label,
                kind: node.kind,
                source_file: node.source_file,
                source_location: node.source_location,
                degree: inDeg + outDeg,
                inDegree: inDeg,
                outDegree: outDeg,
                community: node.community,
                community_name: node.community_name
            };
        })
        .sort((a, b) => b.degree - a.degree || b.inDegree - a.inDegree || a.id.localeCompare(b.id));

    // 5. 의외의 연결(Surprising Connections): 단순 파일 임포트와 포함 관계를 제외하고 실제 심볼 간 교차 연결만 점수화한다.
    const surprisingConnections: SurprisingConnection[] = [];
    for (const link of links) {
        if (['contains', 'method', 'imports'].includes(link.relation)) continue;
        const u = nodes.get(link.source);
        const v = nodes.get(link.target);
        if (!u || !v) continue;
        if (u.kind === 'file' || v.kind === 'file' || u.external || v.external) continue;
        if (u.id.startsWith('unknown::') || v.id.startsWith('unknown::')) continue;
        if (!u.source_file || !v.source_file || u.source_file === v.source_file) continue;

        let score = 1;
        const reasons: string[] = [`파일 간 연결 (${u.source_file} → ${v.source_file})`];
        if (u.community !== v.community) {
            score += 2;
            reasons.push(`서로 다른 커뮤니티 연결 (${u.community_name} → ${v.community_name})`);
        }
        const degU = semanticDegree.get(u.id) || 0;
        const degV = semanticDegree.get(v.id) || 0;
        if (Math.min(degU, degV) <= 2 && Math.max(degU, degV) >= 5) {
            score += 1;
            const periph = degU <= 2 ? u.label : v.label;
            const hub = degU <= 2 ? v.label : u.label;
            reasons.push(`말단 심볼 \`${periph}\`이 핵심 허브 \`${hub}\`에 직접 연결됨`);
        }
        if (link.confidence === 'INFERRED') {
            score += 1;
            reasons.push('임포트·수신자·이름 기반 추론 연결');
        }
        surprisingConnections.push({
            source: link.source,
            target: link.target,
            relation: link.relation,
            confidence: link.confidence,
            confidence_score: link.confidence_score,
            surpriseScore: score,
            reasons
        });
    }
    surprisingConnections.sort((a, b) => b.surpriseScore - a.surpriseScore || a.source.localeCompare(b.source));

    // 6. 파일 간 순환 임포트(Import Cycles) 탐지 — Tarjan SCC로 임의 길이의 순환 그룹을 누락 없이 추출한다.
    const importAdj = new Map<string, string[]>();
    for (const link of links) {
        if (link.relation === 'imports' && fileSet.has(link.source) && fileSet.has(link.target)) {
            const list = importAdj.get(link.source) || [];
            if (!list.includes(link.target)) list.push(link.target);
            importAdj.set(link.source, list);
        }
    }
    const importCycles: string[][] = [];
    const sortedFiles = [...fileSet].sort();
    for (const list of importAdj.values()) list.sort();

    // 반복적 Tarjan SCC로 깊은 호출 스택 없이 상호 도달 가능한 파일 그룹을 찾는다.
    let nextIndex = 0;
    const indices = new Map<string, number>();
    const lowlink = new Map<string, number>();
    const onStack = new Set<string>();
    const tarjanStack: string[] = [];
    const sccs: string[][] = [];

    for (const rootFile of sortedFiles) {
        if (indices.has(rootFile)) continue;
        const callStack: Array<{ node: string; edgeIdx: number }> = [{ node: rootFile, edgeIdx: 0 }];
        indices.set(rootFile, nextIndex);
        lowlink.set(rootFile, nextIndex);
        nextIndex++;
        tarjanStack.push(rootFile);
        onStack.add(rootFile);

        while (callStack.length > 0) {
            const frame = callStack[callStack.length - 1];
            const neighbors = importAdj.get(frame.node) || [];
            if (frame.edgeIdx < neighbors.length) {
                const next = neighbors[frame.edgeIdx++];
                if (!indices.has(next)) {
                    indices.set(next, nextIndex);
                    lowlink.set(next, nextIndex);
                    nextIndex++;
                    tarjanStack.push(next);
                    onStack.add(next);
                    callStack.push({ node: next, edgeIdx: 0 });
                } else if (onStack.has(next)) {
                    lowlink.set(frame.node, Math.min(lowlink.get(frame.node)!, indices.get(next)!));
                }
            } else {
                callStack.pop();
                if (callStack.length > 0) {
                    const parent = callStack[callStack.length - 1].node;
                    lowlink.set(parent, Math.min(lowlink.get(parent)!, lowlink.get(frame.node)!));
                }
                if (lowlink.get(frame.node) === indices.get(frame.node)) {
                    const comp: string[] = [];
                    let w: string;
                    do {
                        w = tarjanStack.pop()!;
                        onStack.delete(w);
                        comp.push(w);
                    } while (w !== frame.node);
                    if (comp.length > 1 || (importAdj.get(frame.node) || []).includes(frame.node)) {
                        comp.sort();
                        sccs.push(comp);
                    }
                }
            }
        }
    }

    // 각 SCC에서 실제 임포트 간선으로 이어진 대표 단순 순환 경로를 최단 경로(BFS)로 추출한다.
    sccs.sort((a, b) => a[0].localeCompare(b[0]));
    const MAX_REPORTED_CYCLES = 100;
    let cycleBudget = 200_000;
    for (const comp of sccs) {
        if (importCycles.length >= MAX_REPORTED_CYCLES || cycleBudget <= 0) break;
        const compSet = new Set(comp);
        const start = comp[0];
        if (comp.length === 1) {
            importCycles.push([start, start]);
            continue;
        }
        // start에서 출발해 SCC 내부 간선만 따라 다시 start로 돌아오는 최단 단순 순환을 찾는다.
        const parent = new Map<string, string>();
        const queue: string[] = [];
        let foundEnd: string | null = null;
        for (const next of importAdj.get(start) || []) {
            if (!compSet.has(next) || next === start) continue;
            parent.set(next, start);
            queue.push(next);
        }
        for (let head = 0; head < queue.length && !foundEnd && cycleBudget-- > 0; head++) {
            const cur = queue[head];
            for (const next of importAdj.get(cur) || []) {
                if (!compSet.has(next)) continue;
                if (next === start) {
                    foundEnd = cur;
                    break;
                }
                if (!parent.has(next)) {
                    parent.set(next, cur);
                    queue.push(next);
                }
            }
        }
        if (foundEnd) {
            const cycle: string[] = [start];
            let cur: string | undefined = foundEnd;
            const rev: string[] = [];
            while (cur && cur !== start) {
                rev.push(cur);
                cur = parent.get(cur);
            }
            rev.reverse();
            cycle.push(...rev, start);
            importCycles.push(cycle);
        }
    }
    // Graphify 0.9.123: 가장 짧은 순환부터 보고해 해결 우선순위를 명확히 한다.
    importCycles.sort((a, b) => a.length - b.length || a.join('->').localeCompare(b.join('->')));

    // 7. 지식 공백(고립 심볼) 및 모호한 관계 목록, 추천 질문 생성
    const isolatedSymbols = [...nodes.values()]
        .filter(n => (n.kind === 'function' || n.kind === 'class') && !n.external && (semanticDegree.get(n.id) || 0) === 0)
        .map(n => `${n.label} (${n.source_file}:${n.source_location})`);

    const ambiguousEdges = links.filter(l => l.confidence === 'AMBIGUOUS');

    const suggestedQuestions: string[] = [];
    if (godNodes.length > 0) {
        const top = godNodes[0];
        suggestedQuestions.push(`가장 연결이 집중된 핵심 추상화 \`${top.label}\` (${top.degree}개 연결, 커뮤니티 \`${top.community_name}\`)의 역할과 하위 의존성은 적절히 분리되어 있습니까?`);
    }
    if (surprisingConnections.length > 0) {
        const topSurprise = surprisingConnections[0];
        suggestedQuestions.push(`\`${topSurprise.source}\`에서 \`${topSurprise.target}\`으로 이어지는 교차 연결(${topSurprise.reasons.join(', ')})은 의도된 아키텍처 경로입니까?`);
    }
    if (ambiguousEdges.length > 0) {
        const sample = ambiguousEdges[0];
        suggestedQuestions.push(`\`${sample.source}\`에서 \`${sample.target}\`으로 향하는 모호한(AMBIGUOUS) 호출·참조의 실제 정의 대상은 무엇입니까?`);
    }
    if (isolatedSymbols.length > 0) {
        suggestedQuestions.push(`의미 연결이 없는 고립 심볼 ${isolatedSymbols.length}개(예: ${isolatedSymbols.slice(0, 2).join(', ')})는 외부 진입점입니까, 아니면 미사용 코드입니까?`);
    }
    if (communities.length > 1) {
        const lowest = [...communities].sort((a, b) => a.cohesion - b.cohesion)[0];
        suggestedQuestions.push(`응집도가 가장 낮은 커뮤니티 \`${lowest.name}\` (Cohesion ${lowest.cohesion}, 노드 ${lowest.size}개)를 더 작은 모듈로 분리할 수 있습니까?`);
    }

    const sortedNodes = [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id));
    const sortedLinks = [...links].sort((a, b) => a.key.localeCompare(b.key));
    const projectTitle = root ? path.basename(root) : 'workspace';
    const subprojectDetection = detectSubprojects(root, projectTitle, sortedNodes);

    // 8. 서브프로젝트별 파일·심볼·관계·교차 연결 요약을 단일 패스로 계산해 리포트·MCP·HTML이 공유한다.
    const subNodeCounts = new Map<string, number>();
    const subFileCounts = new Map<string, number>();
    const subSymbolCounts = new Map<string, number>();
    const subLinkCounts = new Map<string, number>();
    const subTopNodes = new Map<string, ExportedNode[]>();
    for (const projId of subprojectDetection.projectDefs.keys()) {
        subNodeCounts.set(projId, 0);
        subFileCounts.set(projId, 0);
        subSymbolCounts.set(projId, 0);
        subLinkCounts.set(projId, 0);
        subTopNodes.set(projId, []);
    }
    for (const node of sortedNodes) {
        const owner = subprojectDetection.nodeToProject.get(node.id);
        if (!owner) continue;
        subNodeCounts.set(owner, (subNodeCounts.get(owner) || 0) + 1);
        if (node.kind === 'file') subFileCounts.set(owner, (subFileCounts.get(owner) || 0) + 1);
        else if (node.kind !== 'reference' && !node.external) {
            subSymbolCounts.set(owner, (subSymbolCounts.get(owner) || 0) + 1);
            subTopNodes.get(owner)!.push(node);
        }
    }
    const crossCountMap = new Map<string, number>();
    for (const link of sortedLinks) {
        const sp = subprojectDetection.nodeToProject.get(link.source);
        const tp = subprojectDetection.nodeToProject.get(link.target);
        if (sp) subLinkCounts.set(sp, (subLinkCounts.get(sp) || 0) + 1);
        if (tp && tp !== sp) subLinkCounts.set(tp, (subLinkCounts.get(tp) || 0) + 1);
        if (sp && tp && sp !== tp) {
            const key = `${sp}\0${tp}`;
            crossCountMap.set(key, (crossCountMap.get(key) || 0) + 1);
        }
    }
    const subprojects: SubprojectSummary[] = [...subprojectDetection.projectDefs.values()]
        .map(def => {
            const hubs = (subTopNodes.get(def.id) || [])
                .sort((a, b) => (semanticDegree.get(b.id) || 0) - (semanticDegree.get(a.id) || 0) || a.label.localeCompare(b.label))
                .slice(0, 4)
                .map(n => n.label);
            return {
                id: def.id,
                name: def.name,
                rootRel: def.rootRel,
                fileCount: subFileCounts.get(def.id) || 0,
                symbolCount: subSymbolCounts.get(def.id) || 0,
                nodeCount: subNodeCounts.get(def.id) || 0,
                linkCount: subLinkCounts.get(def.id) || 0,
                topHubs: hubs
            };
        })
        .sort((a, b) => b.nodeCount - a.nodeCount || a.name.localeCompare(b.name));
    const crossProjectLinks: CrossProjectLinkSummary[] = [...crossCountMap.entries()]
        .map(([pair, count]) => {
            const [from, to] = pair.split('\0');
            return { from, to, count };
        })
        .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from));

    return {
        nodes: sortedNodes,
        links: sortedLinks,
        communities,
        godNodes,
        surprisingConnections,
        importCycles,
        isolatedSymbols,
        ambiguousEdges,
        suggestedQuestions,
        subprojects,
        crossProjectLinks,
        subprojectDetection
    };
}

/** Graphify 호환 노드·링크 JSON, 상세 분석 리포트(GRAPH_REPORT.md), 대화형 시각화(graph.html)를 내보낸다. */
export async function writeGraphExport(root: string, data: GraphData, parseErrorCount: number) {
    const store = new GraphWorkspaceStore(root);
    const paths = store.getPaths();
    const exported = buildExportedGraph(data, root);
    const commit = getGitCommit(root);
    const graphMeta: Record<string, unknown> = {
        producer: 'lightweight-graph-mcp',
        schema_version: 'lightweight-graph-mcp/2',
        ...(commit ? { built_at_commit: commit } : {})
    };
    const graph = {
        directed: true,
        multigraph: true,
        graph: graphMeta,
        nodes: exported.nodes,
        links: exported.links,
        hyperedges: []
    };

    // 신뢰도 분포·점수 합계·파일 노드 수를 단일 패스로 집계한다(Graphify 0.9.121/0.9.125).
    let extractedCount = 0;
    let inferredCount = 0;
    let ambiguousCount = 0;
    let scoreSum = 0;
    let validScores = 0;
    for (const l of exported.links) {
        if (l.confidence === 'EXTRACTED') extractedCount++;
        else if (l.confidence === 'INFERRED') inferredCount++;
        else if (l.confidence === 'AMBIGUOUS') ambiguousCount++;
        if (Number.isFinite(l.confidence_score)) {
            scoreSum += l.confidence_score;
            validScores++;
        }
    }
    const fileNodesCount = exported.nodes.filter(n => n.kind === 'file').length;
    const totalLinks = Math.max(1, exported.links.length);
    const avgScore = validScores > 0 ? (scoreSum / validScores).toFixed(2) : '1.00';

    const subprojectSection = exported.subprojects.length > 1 ? [
        '## 서브프로젝트 개요 (Subprojects)',
        '| 프로젝트 | 기준 경로 (`path_prefix`) | 파일 | 심볼 | 노드 | 관계 | 대표 허브 |',
        '| --- | --- | ---: | ---: | ---: | ---: | --- |',
        ...exported.subprojects.map(s =>
            `| ${s.name} | \`${s.rootRel || '.'}\` | ${s.fileCount} | ${s.symbolCount} | ${s.nodeCount} | ${s.linkCount} | ${s.topHubs.map(h => `\`${h}\``).join(', ') || '-'} |`),
        '',
        ...(exported.crossProjectLinks.length ? [
            '### 프로젝트 간 교차 의존성 (Cross-Project Links)',
            ...exported.crossProjectLinks.slice(0, 15).map(c => `- \`${c.from}\` → \`${c.to}\`: ${c.count}건`),
            ''
        ] : [])
    ] : [];

    const reportLines: string[] = [
        `# 프로젝트 코드 그래프 리포트 (${path.basename(root)})`,
        '',
        `- 생성 시각: ${new Date().toISOString()} (UTC)`,
        ...(commit ? [`- Git 커밋(built_at_commit): \`${commit}\``] : []),
        '',
        '## 요약',
        `- 전체 노드: ${exported.nodes.length}개 (심볼 ${Object.keys(data.symbols).length}개, 파일 ${fileNodesCount}개)`,
        `- 전체 관계(링크): ${exported.links.length}개`,
        `  - EXTRACTED (구문 직접 추출): ${extractedCount}개 (${Math.round((extractedCount / totalLinks) * 100)}%)`,
        `  - INFERRED (파일·임포트·수신자·이름 기반 해석): ${inferredCount}개 (${Math.round((inferredCount / totalLinks) * 100)}%)`,
        `  - AMBIGUOUS (미해결·다중 후보): ${ambiguousCount}개 (${Math.round((ambiguousCount / totalLinks) * 100)}%)`,
        `- 평균 관계 신뢰도 점수(confidence_score): ${avgScore}`,
        `- 탐지된 커뮤니티: ${exported.communities.length}개`,
        `- 감지된 서브프로젝트: ${exported.subprojects.length}개`,
        `- 구문 오류 또는 부분 지원 문법 파일: ${parseErrorCount}개`,
        '',
        '## AI 탐색 권장 순서',
        '- 전체 파악: `get_project_overview` 또는 위 서브프로젝트 표에서 대상 `path_prefix`를 먼저 확정한다.',
        '- 기능·영향 추적: `query_graph` / `get_god_nodes` / `get_impact` 호출 시 `path_prefix`·`exclude_paths`로 범위를 좁혀 응답 토큰을 절약한다.',
        '- 의존성·순환 점검: `import_cycles`와 `shortest_path`로 결합 경로를 확인한 뒤 해당 파일만 읽는다.',
        '',
        ...subprojectSection,
        '## 핵심 추상화 (God Nodes)',
        ...(exported.godNodes.length
            ? exported.godNodes.slice(0, 10).map((g, idx) =>
                `${idx + 1}. \`${g.label}\` (${g.kind}, \`${g.source_file}:${g.source_location}\`) — 연결 ${g.degree}개 (유입 ${g.inDegree}, 유출 ${g.outDegree}) · 커뮤니티: ${g.community_name}`)
            : ['- 추출된 핵심 심볼이 없습니다.']),
        '',
        '## 의외의 연결 (Surprising Connections)',
        ...(exported.surprisingConnections.length
            ? exported.surprisingConnections.slice(0, 10).map(s =>
                `- \`${s.source}\` --[${s.relation} (${s.confidence}, ${s.confidence_score})]--> \`${s.target}\` (${s.reasons.join(', ')})`)
            : ['- 파일·커뮤니티 경계를 넘는 특이 연결이 없습니다.']),
        '',
        '## 순환 임포트 (Import Cycles)',
        ...(exported.importCycles.length
            ? exported.importCycles.slice(0, 20).map(cycle => `- ${cycle.map(f => `\`${f}\``).join(' → ')}`)
            : ['- 탐지된 파일 간 순환 임포트가 없습니다.']),
        '',
        '## 커뮤니티 (Communities)',
        ...(exported.communities.length
            ? exported.communities.slice(0, 15).map(c =>
                `### 커뮤니티 #${c.id}: ${c.name}\n- 노드 수: ${c.size}개 · 응집도(Cohesion): ${c.cohesion}\n- 주요 파일: ${c.files.slice(0, 5).join(', ') || '외부/공통'}\n- 대표 노드: ${c.sampleNodes.join(', ')}`)
            : ['- 커뮤니티 정보가 없습니다.']),
        '',
        '## 확인이 필요한 관계 (Ambiguous Edges)',
        ...(exported.ambiguousEdges.length
            ? exported.ambiguousEdges.slice(0, 15).map(e =>
                `- \`${e.source}\` --[${e.relation}]--> \`${e.target}\` (${e.source_file || '출처 미상'} ${e.source_location})`)
            : ['- 미해결(AMBIGUOUS) 관계가 없습니다.']),
        '',
        '## 지식 공백 (Knowledge Gaps)',
        ...(exported.isolatedSymbols.length
            ? [`- 호출·상속 관계가 없는 고립 심볼 (${exported.isolatedSymbols.length}개): ${exported.isolatedSymbols.slice(0, 15).join(', ')}`]
            : ['- 모든 심볼이 최소 1개 이상의 의미 관계로 연결되어 있습니다.']),
        '',
        '## 추천 질문 (Suggested Questions)',
        ...exported.suggestedQuestions.map(q => `- ${q}`),
        ''
    ];

    // 기계·도구 소비용 graph.json은 들여쓰기를 생략해 직렬화 시간과 파일 크기를 크게 줄인다.
    await writeFileAtomic(paths.graphPath, JSON.stringify(graph));
    await writeFileAtomic(paths.reportPath, reportLines.join('\n'));
    const htmlBundle = await writeGraphHtmlBundle(
        paths.outputDir,
        path.basename(root),
        root,
        exported.nodes,
        exported.links,
        exported.communities,
        exported.subprojectDetection
    );
    return {
        graphPath: paths.graphPath,
        reportPath: paths.reportPath,
        htmlPath: htmlBundle.htmlPath,
        htmlDataDir: htmlBundle.htmlDataDir,
        projectsCount: htmlBundle.projectsCount
    };
}
