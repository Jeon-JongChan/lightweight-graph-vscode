import * as fs from 'fs';
import * as path from 'path';
import type { CommunitySummary, ExportedLink, ExportedNode, SubprojectDetectionResult } from './export';
import { detectSubprojects } from './export';
import { writeFileAtomic } from './cache';
import { CrossProjectLinkSummary, generateHubHtml, HtmlProjectSummary, serializeSafeJs } from './html-template';

export { detectSubprojects };
export type { CrossProjectLinkSummary, HtmlProjectSummary };

/** HTML 번들 내보내기 결과 경로 및 프로젝트 수 정보이다. */
export interface HtmlBundleResult {
    htmlPath: string;
    htmlDataDir: string;
    projectsCount: number;
    projects: HtmlProjectSummary[];
}

/** 프로젝트별 컴팩트 청크 직렬화 페이로드를 생성한다. */
function buildProjectChunkPayload(
    projDef: { id: string; name: string; rootRel: string },
    ownedNodes: ExportedNode[],
    proxyNodes: Array<{ node: ExportedNode; remoteProjId: string }>,
    projLinks: ExportedLink[],
    communityNameById: Map<number, string>
) {
    const kinds: string[] = [];
    const kindIdxMap = new Map<string, number>();
    const rels: string[] = [];
    const relIdxMap = new Map<string, number>();
    const confs: string[] = [];
    const confIdxMap = new Map<string, number>();
    // files[0]은 빈 문자열(외부/미해결 노드)로 예약한다.
    const files: string[] = [''];
    const fileIdxMap = new Map<string, number>([['', 0]]);

    const intern = (arr: string[], map: Map<string, number>, val: string): number => {
        let idx = map.get(val);
        if (idx === undefined) {
            idx = arr.length;
            arr.push(val);
            map.set(val, idx);
        }
        return idx;
    };

    const commCounts = new Map<number, number>();
    const nodeIdxById = new Map<string, number>();
    const compactNodes: Array<Array<string | number>> = [];

    const pushNode = (node: ExportedNode, remoteProjId: string) => {
        if (nodeIdxById.has(node.id)) return;
        const idx = compactNodes.length;
        nodeIdxById.set(node.id, idx);

        const fileIdx = intern(files, fileIdxMap, node.source_file || '');
        const kindIdx = intern(kinds, kindIdxMap, node.kind || 'reference');
        const flags = (node.external ? 1 : 0) | (remoteProjId ? 2 : 0);

        // 심볼 ID 대부분이 `<source_file>::<name>` 형식이므로 접두사 중복을 제거해 청크 크기를 대폭 줄인다.
        let idPart = node.id;
        if (fileIdx > 0) {
            if (node.id === node.source_file) {
                idPart = '';
            } else if (node.id.startsWith(`${node.source_file}::`)) {
                idPart = node.id.slice(node.source_file.length);
            }
        }

        commCounts.set(node.community, (commCounts.get(node.community) || 0) + 1);
        const tuple: Array<string | number> = [
            idPart,
            node.label,
            kindIdx,
            fileIdx,
            node.source_location || '',
            node.community,
            flags
        ];
        if (remoteProjId) tuple.push(remoteProjId);
        compactNodes.push(tuple);
    };

    for (const node of ownedNodes) pushNode(node, '');
    for (const proxy of proxyNodes) pushNode(proxy.node, proxy.remoteProjId);

    const compactLinks: Array<[number, number, number, number, number]> = [];
    for (const link of projLinks) {
        const sIdx = nodeIdxById.get(link.source);
        const tIdx = nodeIdxById.get(link.target);
        if (sIdx === undefined || tIdx === undefined) continue;
        compactLinks.push([
            sIdx,
            tIdx,
            intern(rels, relIdxMap, link.relation),
            intern(confs, confIdxMap, link.confidence),
            link.weight || 1
        ]);
    }

    const comms: Array<[number, string, number]> = [...commCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .map(([commId, count]) => [commId, communityNameById.get(commId) || `커뮤니티 ${commId}`, count]);

    return {
        id: projDef.id,
        name: projDef.name,
        rootRel: projDef.rootRel,
        kinds,
        rels,
        confs,
        files,
        comms,
        nodes: compactNodes,
        links: compactLinks
    };
}

/** 프로젝트별 컴팩트 청크(graph-data/*.js)와 경량 허브 뷰어(graph.html)를 원자적으로 내보낸다. */
export async function writeGraphHtmlBundle(
    outputDir: string,
    projectTitle: string,
    workspaceRoot: string,
    nodes: ExportedNode[],
    links: ExportedLink[],
    communities: CommunitySummary[],
    precomputedDetection?: SubprojectDetectionResult
): Promise<HtmlBundleResult> {
    const htmlPath = path.join(outputDir, 'graph.html');
    const htmlDataDir = path.join(outputDir, 'graph-data');
    fs.mkdirSync(htmlDataDir, { recursive: true });

    const { nodeToProject, projectDefs } = precomputedDetection ?? detectSubprojects(workspaceRoot, projectTitle, nodes);
    const nodeById = new Map(nodes.map(n => [n.id, n]));
    const communityNameById = new Map(communities.map(c => [c.id, c.name]));

    // 프로젝트별 소유 노드·링크·원격 프록시 노드와 프로젝트 간 교차 연결 수를 단일 패스로 집계한다.
    const ownedByProj = new Map<string, ExportedNode[]>();
    const linksByProj = new Map<string, ExportedLink[]>();
    const proxyByProj = new Map<string, Map<string, { node: ExportedNode; remoteProjId: string }>>();
    const degreeByNode = new Map<string, number>();

    for (const projId of projectDefs.keys()) {
        ownedByProj.set(projId, []);
        linksByProj.set(projId, []);
        proxyByProj.set(projId, new Map());
    }
    for (const node of nodes) {
        const owner = nodeToProject.get(node.id);
        if (owner) ownedByProj.get(owner)!.push(node);
    }

    const crossLinkCounts = new Map<string, number>();
    for (const link of links) {
        degreeByNode.set(link.source, (degreeByNode.get(link.source) || 0) + 1);
        degreeByNode.set(link.target, (degreeByNode.get(link.target) || 0) + 1);

        const srcProj = nodeToProject.get(link.source);
        const tgtProj = nodeToProject.get(link.target);
        if (!srcProj && !tgtProj) continue;

        if (srcProj && tgtProj && srcProj !== tgtProj) {
            const pairKey = `${srcProj}\0${tgtProj}`;
            crossLinkCounts.set(pairKey, (crossLinkCounts.get(pairKey) || 0) + 1);
        }

        const targets = srcProj && tgtProj && srcProj !== tgtProj ? [srcProj, tgtProj] : [srcProj || tgtProj!];
        for (const p of targets) {
            linksByProj.get(p)!.push(link);
            if (srcProj !== p) {
                const srcNode = nodeById.get(link.source);
                if (srcNode && !proxyByProj.get(p)!.has(srcNode.id)) {
                    proxyByProj.get(p)!.set(srcNode.id, { node: srcNode, remoteProjId: srcProj || '' });
                }
            }
            if (tgtProj !== p) {
                const tgtNode = nodeById.get(link.target);
                if (tgtNode && !proxyByProj.get(p)!.has(tgtNode.id)) {
                    proxyByProj.get(p)!.set(tgtNode.id, { node: tgtNode, remoteProjId: tgtProj || '' });
                }
            }
        }
    }

    const projectSummaries: HtmlProjectSummary[] = [];
    const writtenChunkNames = new Set<string>();

    for (const projDef of projectDefs.values()) {
        const owned = ownedByProj.get(projDef.id) || [];
        const proxies = [...(proxyByProj.get(projDef.id)?.values() || [])];
        const projLinks = linksByProj.get(projDef.id) || [];
        const payload = buildProjectChunkPayload(projDef, owned, proxies, projLinks, communityNameById);

        const chunkName = `${projDef.id}.js`;
        writtenChunkNames.add(chunkName);
        const chunkPath = path.join(htmlDataDir, chunkName);
        const chunkContent = `window.__GRAPH_CHUNKS__=window.__GRAPH_CHUNKS__||{};window.__GRAPH_CHUNKS__[${serializeSafeJs(projDef.id)}]=${serializeSafeJs(payload)};window.__ON_GRAPH_CHUNK__&&window.__ON_GRAPH_CHUNK__(${serializeSafeJs(projDef.id)});\n`;
        await writeFileAtomic(chunkPath, chunkContent);

        const fileCount = owned.filter(n => n.kind === 'file').length;
        const symbolCount = owned.filter(n => n.kind !== 'file' && n.kind !== 'reference' && !n.external).length;
        const topHubs = owned
            .filter(n => n.kind !== 'file' && n.kind !== 'reference' && !n.external)
            .sort((a, b) => (degreeByNode.get(b.id) || 0) - (degreeByNode.get(a.id) || 0) || a.label.localeCompare(b.label))
            .slice(0, 4)
            .map(n => n.label);

        projectSummaries.push({
            id: projDef.id,
            name: projDef.name,
            rootRel: projDef.rootRel,
            chunkFile: `graph-data/${chunkName}`,
            fileCount,
            symbolCount,
            nodeCount: payload.nodes.length,
            linkCount: payload.links.length,
            communityCount: payload.comms.length,
            topHubs
        });
    }

    // 이전 빌드에서 남아 있는 오래된 청크 파일을 정리한다.
    for (const entry of await fs.promises.readdir(htmlDataDir)) {
        if (entry.endsWith('.js') && !writtenChunkNames.has(entry)) {
            await fs.promises.unlink(path.join(htmlDataDir, entry)).catch(() => { /* 정리 실패 무시 */ });
        }
    }

    projectSummaries.sort((a, b) => b.nodeCount - a.nodeCount || a.name.localeCompare(b.name));
    const crossLinks: CrossProjectLinkSummary[] = [...crossLinkCounts.entries()]
        .map(([pair, count]) => {
            const [from, to] = pair.split('\0');
            return { from, to, count };
        })
        .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from));

    const totalFiles = nodes.filter(n => n.kind === 'file').length;
    const htmlContent = generateHubHtml(projectTitle, projectSummaries, crossLinks, {
        nodes: nodes.length,
        links: links.length,
        files: totalFiles,
        communities: communities.length
    });
    await writeFileAtomic(htmlPath, htmlContent);

    return {
        htmlPath,
        htmlDataDir,
        projectsCount: projectSummaries.length,
        projects: projectSummaries
    };
}
