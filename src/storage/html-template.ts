/** 허브 매니페스트에 기록되는 개별 프로젝트 요약 메타데이터이다. */
export interface HtmlProjectSummary {
    id: string;
    name: string;
    rootRel: string;
    chunkFile: string;
    fileCount: number;
    symbolCount: number;
    nodeCount: number;
    linkCount: number;
    communityCount: number;
    topHubs: string[];
}

/** 프로젝트 간 교차 의존성 집계 항목이다. */
export interface CrossProjectLinkSummary {
    from: string;
    to: string;
    count: number;
}

/** 스크립트 태그나 JS 문자열 내에서 깨질 수 있는 문자를 안전하게 이스케이프한다. */
export function serializeSafeJs(value: unknown): string {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/** HTML 본문 텍스트에 안전한 문자 이스케이프를 적용한다. */
export function escapeHtmlText(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

/** 허브 화면과 고성능 캔버스 뷰어(O(N+E) 레이아웃, 뷰포트 컬링, LOD)를 포함한 graph.html을 생성한다. */
export function generateHubHtml(
    projectTitle: string,
    projects: HtmlProjectSummary[],
    crossLinks: CrossProjectLinkSummary[],
    totals: { nodes: number; links: number; files: number; communities: number }
): string {
    const title = escapeHtmlText(projectTitle);
    const palette = ['#4f46e5', '#0891b2', '#059669', '#d97706', '#dc2626', '#7c3aed', '#db2777', '#2563eb', '#65a30d', '#ea580c'];
    const manifestJson = serializeSafeJs({ projectTitle, projects, crossLinks, totals, palette });

    return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title} - 코드 그래프 시각화</title>
<style>
  :root { --bg: #0f172a; --panel: #1e293b; --card: #162033; --text: #f8fafc; --muted: #94a3b8; --border: #334155; --accent: #38bdf8; --warn: #f59e0b; }
  body.light { --bg: #f8fafc; --panel: #ffffff; --card: #f1f5f9; --text: #0f172a; --muted: #475569; --border: #cbd5e1; --accent: #0284c7; --warn: #d97706; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
  header { background: var(--panel); border-bottom: 1px solid var(--border); padding: 10px 16px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; z-index: 5; }
  header h1 { font-size: 15px; font-weight: 600; margin-right: 4px; white-space: nowrap; }
  input, select, button { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 13px; }
  select { max-width: 260px; }
  button { cursor: pointer; }
  button:hover { border-color: var(--accent); }
  .stats { font-size: 12px; color: var(--muted); margin-left: auto; white-space: nowrap; }
  main { flex: 1; display: flex; position: relative; overflow: hidden; }
  .hidden { display: none !important; }
  #hubView { flex: 1; overflow-y: auto; padding: 24px; display: flex; flex-direction: column; gap: 24px; }
  .hub-summary { display: flex; gap: 12px; flex-wrap: wrap; }
  .stat-pill { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; font-size: 13px; }
  .stat-pill strong { font-size: 16px; color: var(--accent); margin-left: 6px; }
  .project-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 14px; }
  .proj-card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; cursor: pointer; display: flex; flex-direction: column; gap: 8px; transition: border-color 0.15s, transform 0.1s; }
  .proj-card:hover { border-color: var(--accent); transform: translateY(-1px); }
  .proj-title { font-size: 15px; font-weight: 600; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .proj-path { font-family: monospace; font-size: 11px; color: var(--muted); word-break: break-all; }
  .proj-metrics { display: flex; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
  .proj-hubs { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 2px; }
  .cross-box { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  .cross-box h2 { font-size: 14px; margin-bottom: 10px; }
  .cross-list { display: flex; flex-wrap: wrap; gap: 8px; }
  .cross-item { background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 12px; cursor: pointer; }
  .cross-item:hover { border-color: var(--accent); }
  #canvasView { flex: 1; display: flex; position: relative; overflow: hidden; width: 100%; }
  canvas { flex: 1; min-width: 0; height: 100%; cursor: grab; display: block; }
  canvas:active { cursor: grabbing; }
  aside { width: clamp(340px, 26vw, 560px); min-width: 340px; background: var(--panel); border-left: 1px solid var(--border); padding: 14px; overflow-y: auto; overflow-x: hidden; font-size: 13px; display: flex; flex-direction: column; gap: 10px; flex-shrink: 0; }
  #tooltip { position: absolute; pointer-events: none; background: rgba(15, 23, 42, 0.94); color: #f8fafc; border: 1px solid var(--accent); border-radius: 6px; padding: 6px 10px; font-size: 12px; max-width: 360px; word-break: break-word; z-index: 8; box-shadow: 0 4px 14px rgba(0,0,0,0.35); }
  body.light #tooltip { background: rgba(255, 255, 255, 0.96); color: #0f172a; }
  aside h2 { font-size: 13px; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
  .badge { display: inline-block; padding: 2px 6px; border-radius: 4px; font-size: 11px; background: var(--bg); border: 1px solid var(--border); margin-right: 4px; margin-bottom: 4px; }
  .badge-remote { border-color: var(--warn); color: var(--warn); }
  ul { list-style: none; display: flex; flex-direction: column; gap: 4px; max-height: 240px; overflow-y: auto; }
  li { padding: 4px 6px; border-radius: 4px; background: var(--bg); font-family: monospace; font-size: 11px; word-break: break-all; cursor: pointer; }
  li:hover { border-left: 2px solid var(--accent); }
  #overlay { position: absolute; inset: 0; background: rgba(15, 23, 42, 0.72); display: flex; align-items: center; justify-content: center; z-index: 10; font-size: 14px; padding: 20px; text-align: center; }
  body.light #overlay { background: rgba(248, 250, 252, 0.85); }
  .overlay-box { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 18px 24px; max-width: 520px; line-height: 1.6; }
  .more-btn { margin-top: 4px; width: 100%; font-size: 12px; }
</style>
</head>
<body>
<header>
  <h1>${title} 코드 그래프</h1>
  <select id="projectSelect" title="프로젝트 선택"></select>
  <input id="search" type="search" placeholder="심볼·파일 검색 (Enter 이동)..." />
  <select id="commFilter"><option value="all">전체 커뮤니티</option></select>
  <select id="kindFilter">
    <option value="all">전체 종류</option>
    <option value="symbols">심볼만 (파일·스텁 제외)</option>
    <option value="file">파일만</option>
  </select>
  <button id="resetBtn" type="button">화면 맞춤</button>
  <button id="themeBtn" type="button">테마 전환</button>
  <span class="stats" id="statsText"></span>
</header>
<main>
  <section id="hubView" class="hidden"></section>
  <section id="canvasView" class="hidden">
    <canvas id="graphCanvas"></canvas>
    <div id="tooltip" class="hidden"></div>
    <aside id="inspector">
      <h2>노드 상세 정보</h2>
      <div id="nodeDetails">노드를 클릭하거나 검색하면 상세 연결과 소스 위치를 표시합니다.</div>
    </aside>
  </section>
  <div id="overlay" class="hidden"><div class="overlay-box" id="overlayText"></div></div>
</main>
<script>
const MANIFEST = ${manifestJson};
const projectSelect = document.getElementById('projectSelect');
const searchInput = document.getElementById('search');
const commFilter = document.getElementById('commFilter');
const kindFilter = document.getElementById('kindFilter');
const statsText = document.getElementById('statsText');
const hubView = document.getElementById('hubView');
const canvasView = document.getElementById('canvasView');
const canvas = document.getElementById('graphCanvas');
const ctx = canvas.getContext('2d');
const nodeDetails = document.getElementById('nodeDetails');
const tooltip = document.getElementById('tooltip');
const overlay = document.getElementById('overlay');
const overlayText = document.getElementById('overlayText');

window.__GRAPH_CHUNKS__ = window.__GRAPH_CHUNKS__ || {};
const chunkWaiters = new Map();
const decodedProjects = new Map();
const projSummaryById = new Map(MANIFEST.projects.map(p => [p.id, p]));

/** 청크 스크립트가 로드 완료되었을 때 대기 중인 로더 프로미스를 해제한다. */
window.__ON_GRAPH_CHUNK__ = function(id) {
  const waiters = chunkWaiters.get(id);
  if (waiters) {
    chunkWaiters.delete(id);
    waiters.forEach(w => w.resolve(window.__GRAPH_CHUNKS__[id]));
  }
};

/** HTML 문자열 인젝션을 막기 위해 특수 문자를 이스케이프한다. */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

/** 로딩 또는 오류 안내 오버레이를 표시하거나 숨긴다. */
function setOverlay(message) {
  if (!message) {
    overlay.classList.add('hidden');
    return;
  }
  overlayText.innerHTML = message;
  overlay.classList.remove('hidden');
}

/** file:// 환경에서도 동작하도록 동적 script 태그로 프로젝트 청크를 지연 로드한다. */
function loadProjectChunk(projId) {
  if (window.__GRAPH_CHUNKS__[projId]) return Promise.resolve(window.__GRAPH_CHUNKS__[projId]);
  const summary = projSummaryById.get(projId);
  if (!summary) return Promise.reject(new Error('알 수 없는 프로젝트: ' + projId));
  return new Promise((resolve, reject) => {
    const existing = chunkWaiters.get(projId);
    if (existing) {
      existing.push({ resolve, reject });
      return;
    }
    chunkWaiters.set(projId, [{ resolve, reject }]);
    const script = document.createElement('script');
    script.src = summary.chunkFile;
    script.async = true;
    script.onload = () => {
      if (window.__GRAPH_CHUNKS__[projId]) {
        window.__ON_GRAPH_CHUNK__(projId);
      } else {
        const waiters = chunkWaiters.get(projId) || [];
        chunkWaiters.delete(projId);
        waiters.forEach(w => w.reject(new Error('청크 데이터가 비어 있습니다: ' + summary.chunkFile)));
      }
    };
    script.onerror = () => {
      const waiters = chunkWaiters.get(projId) || [];
      chunkWaiters.delete(projId);
      waiters.forEach(w => w.reject(new Error('청크 파일을 불러올 수 없습니다: ' + summary.chunkFile)));
    };
    document.head.appendChild(script);
  });
}

/** 컴팩트 청크를 디코딩하고 O(N+E) 커뮤니티 클러스터 레이아웃과 공간 그리드를 구축한다. */
function decodeAndLayoutProject(raw) {
  const N = raw.nodes.length;
  const E = raw.links.length;
  const commNameById = new Map(raw.comms.map(c => [c[0], c[1]]));
  const nodes = new Array(N);
  const nodeById = new Map();
  const outAdj = new Array(N);
  const inAdj = new Array(N);

  for (let i = 0; i < N; i++) {
    const t = raw.nodes[i];
    const file = raw.files[t[3]] || '';
    const idPart = t[0];
    const id = t[3] > 0 ? (idPart === '' ? file : (idPart.startsWith('::') ? file + idPart : idPart)) : idPart;
    const flags = t[6] || 0;
    const n = {
      idx: i,
      id,
      idLower: id.toLowerCase(),
      label: t[1],
      labelLower: String(t[1]).toLowerCase(),
      kind: raw.kinds[t[2]] || 'reference',
      source_file: file,
      source_location: t[4] || '',
      community: t[5],
      community_name: commNameById.get(t[5]) || ('커뮤니티 ' + t[5]),
      external: Boolean(flags & 1),
      remoteProj: (flags & 2) ? (t[7] || '') : '',
      x: 0,
      y: 0,
      deg: 0,
      r: 4.5
    };
    nodes[i] = n;
    nodeById.set(id, n);
    outAdj[i] = [];
    inAdj[i] = [];
  }

  const links = new Array(E);
  for (let i = 0; i < E; i++) {
    const l = raw.links[i];
    const s = l[0], t = l[1];
    const rel = raw.rels[l[2]] || 'references';
    const conf = raw.confs[l[3]] || 'EXTRACTED';
    links[i] = { s, t, rel, conf, weight: l[4] || 1, isContains: rel === 'contains', isAmbiguous: conf === 'AMBIGUOUS' };
    nodes[s].deg++;
    nodes[t].deg++;
    outAdj[s].push(i);
    inAdj[t].push(i);
  }

  for (let i = 0; i < N; i++) {
    nodes[i].r = Math.min(14, 3.8 + Math.sqrt(nodes[i].deg) * 1.15);
  }

  // 커뮤니티별 그룹화 후 충분한 여백을 둔 동심원 링 패킹(O(C)) + 내부 해바라기 나선 배치(O(N))로 겹침을 방지한다.
  const commGroups = new Map();
  for (let i = 0; i < N; i++) {
    const c = nodes[i].community;
    let list = commGroups.get(c);
    if (!list) { list = []; commGroups.set(c, list); }
    list.push(i);
  }
  const sortedGroups = [...commGroups.entries()].sort((a, b) => b[1].length - a[1].length || a[0] - b[0]);
  const commMeta = new Map();
  const commCircles = [];
  const goldenAngle = 2.399963229728653;

  let currentOuterR = 0;
  let ringIdx = 0;
  while (ringIdx < sortedGroups.length) {
    if (ringIdx === 0) {
      const [cid, members] = sortedGroups[0];
      const radius = Math.max(90, Math.sqrt(members.length) * 38 + 36);
      const info = { cid, name: commNameById.get(cid) || ('커뮤니티 ' + cid), size: members.length, cx: 0, cy: 0, radius, hubIdx: members[0] };
      commMeta.set(cid, info);
      commCircles.push(info);
      currentOuterR = radius + 90;
      ringIdx++;
      continue;
    }
    const firstRadius = Math.max(75, Math.sqrt(sortedGroups[ringIdx][1].length) * 38 + 30);
    const centerDist = currentOuterR + firstRadius + 70;
    let angle = 0;
    let ringMaxR = firstRadius;
    const startIdx = ringIdx;
    while (ringIdx < sortedGroups.length) {
      const [cid, members] = sortedGroups[ringIdx];
      const radius = Math.max(75, Math.sqrt(members.length) * 38 + 30);
      const step = (radius * 2 + 72) / Math.max(1, centerDist);
      if (ringIdx > startIdx && angle + step > Math.PI * 2) break;
      const midAngle = angle + step * 0.5;
      const info = { cid, name: commNameById.get(cid) || ('커뮤니티 ' + cid), size: members.length, cx: Math.cos(midAngle) * centerDist, cy: Math.sin(midAngle) * centerDist, radius, hubIdx: members[0] };
      commMeta.set(cid, info);
      commCircles.push(info);
      if (radius > ringMaxR) ringMaxR = radius;
      angle += step;
      ringIdx++;
    }
    currentOuterR = centerDist + ringMaxR + 80;
  }

  const communityHubs = [];
  for (const [cid, members] of sortedGroups) {
    members.sort((a, b) => nodes[b].deg - nodes[a].deg || a - b);
    const meta = commMeta.get(cid);
    meta.hubIdx = members[0];
    communityHubs.push(members[0]);
    for (let k = 0; k < members.length; k++) {
      const n = nodes[members[k]];
      const localR = k === 0 ? 0 : 34 * Math.sqrt(k);
      const ang = k * goldenAngle;
      n.x = meta.cx + Math.cos(ang) * localR;
      n.y = meta.cy + Math.sin(ang) * localR;
    }
  }

  // 소형 그래프(N <= 350)만 짧은 반발력 보정을 적용하고, 대형 그래프는 뭉침을 막기 위해 약한 O(E) 보정만 실행한다.
  if (N > 1 && N <= 350) {
    const vx = new Float64Array(N);
    const vy = new Float64Array(N);
    for (let iter = 0; iter < 25; iter++) {
      for (let i = 0; i < N; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < N; j++) {
          const b = nodes[j];
          const dx = b.x - a.x || 0.1, dy = b.y - a.y || 0.1;
          const d2 = dx * dx + dy * dy;
          if (d2 < 80000) {
            const f = 320 / Math.max(40, d2);
            vx[i] -= dx * f; vy[i] -= dy * f;
            vx[j] += dx * f; vy[j] += dy * f;
          }
        }
      }
      for (let i = 0; i < E; i++) {
        const l = links[i];
        const a = nodes[l.s], b = nodes[l.t];
        const dx = b.x - a.x, dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 1;
        const target = l.isContains ? 55 : 110;
        const f = (dist - target) * 0.015;
        const fx = (dx / dist) * f, fy = (dy / dist) * f;
        vx[l.s] += fx; vy[l.s] += fy;
        vx[l.t] -= fx; vy[l.t] -= fy;
      }
      for (let i = 0; i < N; i++) {
        nodes[i].x += Math.max(-14, Math.min(14, vx[i]));
        nodes[i].y += Math.max(-14, Math.min(14, vy[i]));
        vx[i] *= 0.65; vy[i] *= 0.65;
      }
    }
  } else if (N > 350 && E > 0) {
    const dxSum = new Float64Array(N);
    const dySum = new Float64Array(N);
    const cnt = new Int32Array(N);
    for (let iter = 0; iter < 3; iter++) {
      dxSum.fill(0); dySum.fill(0); cnt.fill(0);
      for (let i = 0; i < E; i++) {
        const l = links[i];
        const a = nodes[l.s], b = nodes[l.t];
        if (a.community !== b.community) continue;
        const w = l.isContains ? 0.35 : 0.7;
        dxSum[l.s] += (b.x - a.x) * w; dySum[l.s] += (b.y - a.y) * w; cnt[l.s]++;
        dxSum[l.t] += (a.x - b.x) * w; dySum[l.t] += (a.y - b.y) * w; cnt[l.t]++;
      }
      for (let i = 0; i < N; i++) {
        if (cnt[i] === 0) continue;
        const n = nodes[i];
        const meta = commMeta.get(n.community);
        const nx = n.x + (dxSum[i] / cnt[i]) * 0.1;
        const ny = n.y + (dySum[i] / cnt[i]) * 0.1;
        const dist = Math.hypot(nx - meta.cx, ny - meta.cy);
        if (dist >= 20 && dist <= meta.radius) {
          n.x = nx; n.y = ny;
        }
      }
    }
  }

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < N; i++) {
    const n = nodes[i];
    if (n.x < minX) minX = n.x;
    if (n.x > maxX) maxX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.y > maxY) maxY = n.y;
  }
  if (!isFinite(minX)) { minX = -100; maxX = 100; minY = -100; maxY = 100; }

  const proj = {
    id: raw.id,
    name: raw.name,
    rootRel: raw.rootRel,
    comms: raw.comms,
    commCircles,
    nodes,
    links,
    nodeById,
    outAdj,
    inAdj,
    communityHubs,
    bounds: { minX, maxX, minY, maxY },
    cellSize: 64,
    grid: new Map()
  };
  rebuildSpatialGrid(proj);
  return proj;
}

/** 빠른 마우스 클릭 히트 테스트를 위해 노드를 공간 해시 그리드에 색인한다. */
function rebuildSpatialGrid(proj) {
  proj.grid.clear();
  const cs = proj.cellSize;
  for (let i = 0; i < proj.nodes.length; i++) {
    const n = proj.nodes[i];
    const key = Math.floor(n.x / cs) + ',' + Math.floor(n.y / cs);
    let bucket = proj.grid.get(key);
    if (!bucket) { bucket = []; proj.grid.set(key, bucket); }
    bucket.push(i);
  }
}

let activeProj = null;
let visibleMask = new Uint8Array(0);
let visibleIndices = [];
let camX = 0, camY = 0, scale = 1;
let selectedIdx = -1, hoverIdx = -1, dragIdx = -1, isPanning = false, startX = 0, startY = 0;
let rafId = 0;

/** 다중 프로젝트 허브 개요 화면을 렌더링한다. */
function renderHub() {
  activeProj = null;
  selectedIdx = -1;
  hubView.classList.remove('hidden');
  canvasView.classList.add('hidden');
  searchInput.disabled = true;
  commFilter.disabled = true;
  kindFilter.disabled = true;
  statsText.textContent = \`프로젝트 \${MANIFEST.projects.length}개 · 전체 노드 \${MANIFEST.totals.nodes.toLocaleString()}개 · 관계 \${MANIFEST.totals.links.toLocaleString()}개\`;

  const cardsHtml = MANIFEST.projects.map(p => \`
    <div class="proj-card" data-proj="\${escapeHtml(p.id)}">
      <div class="proj-title">
        <span>\${escapeHtml(p.name)}</span>
        <span class="badge">\${p.nodeCount.toLocaleString()} 노드</span>
      </div>
      <div class="proj-path">\${escapeHtml(p.rootRel || '(워크스페이스 루트)')}</div>
      <div class="proj-metrics">
        <span>파일 \${p.fileCount.toLocaleString()}</span>
        <span>· 심볼 \${p.symbolCount.toLocaleString()}</span>
        <span>· 관계 \${p.linkCount.toLocaleString()}</span>
        <span>· 커뮤니티 \${p.communityCount.toLocaleString()}</span>
      </div>
      <div class="proj-hubs">\${p.topHubs.map(h => \`<span class="badge">\${escapeHtml(h)}</span>\`).join('')}</div>
    </div>
  \`).join('');

  const crossHtml = MANIFEST.crossLinks.length ? \`
    <div class="cross-box">
      <h2>프로젝트 간 교차 연결 (\${MANIFEST.crossLinks.length}쌍)</h2>
      <div class="cross-list">
        \${MANIFEST.crossLinks.slice(0, 30).map(c => {
          const fromName = projSummaryById.get(c.from)?.name || c.from;
          const toName = projSummaryById.get(c.to)?.name || c.to;
          return \`<div class="cross-item" data-proj="\${escapeHtml(c.from)}">\${escapeHtml(fromName)} → \${escapeHtml(toName)} (<strong>\${c.count.toLocaleString()}</strong>)</div>\`;
        }).join('')}
      </div>
    </div>
  \` : '';

  hubView.innerHTML = \`
    <div class="hub-summary">
      <div class="stat-pill">감지된 프로젝트<strong>\${MANIFEST.projects.length}</strong></div>
      <div class="stat-pill">전체 파일<strong>\${MANIFEST.totals.files.toLocaleString()}</strong></div>
      <div class="stat-pill">전체 노드<strong>\${MANIFEST.totals.nodes.toLocaleString()}</strong></div>
      <div class="stat-pill">전체 관계<strong>\${MANIFEST.totals.links.toLocaleString()}</strong></div>
      <div class="stat-pill">커뮤니티<strong>\${MANIFEST.totals.communities.toLocaleString()}</strong></div>
    </div>
    <div class="project-grid">\${cardsHtml}</div>
    \${crossHtml}
  \`;

  hubView.querySelectorAll('[data-proj]').forEach(el => {
    el.addEventListener('click', () => openProject(el.getAttribute('data-proj')));
  });
}

/** 선택한 프로젝트 청크를 로드하고 캔버스 뷰를 활성화한다. */
async function openProject(projId, focusNodeId) {
  if (!projId || projId === '__hub__') {
    projectSelect.value = '__hub__';
    renderHub();
    return;
  }
  const summary = projSummaryById.get(projId);
  if (!summary) return;
  projectSelect.value = projId;

  if (!decodedProjects.has(projId)) {
    setOverlay(\`<strong>\${escapeHtml(summary.name)}</strong> 데이터를 불러오고 배치하는 중...<br/><span style="font-size:12px;color:var(--muted);">노드 \${summary.nodeCount.toLocaleString()}개 · 관계 \${summary.linkCount.toLocaleString()}개</span>\`);
    await new Promise(r => setTimeout(r, 20));
    try {
      const raw = await loadProjectChunk(projId);
      decodedProjects.set(projId, decodeAndLayoutProject(raw));
    } catch (err) {
      setOverlay(\`<strong>프로젝트 데이터 로드 실패</strong><br/>\${escapeHtml(err.message)}<br/><span style="font-size:12px;color:var(--muted);">graph.html과 같은 폴더에 graph-data/ 디렉터리가 함께 있는지 확인하세요.</span><br/><button id="closeErrBtn" style="margin-top:10px;">닫기</button>\`);
      document.getElementById('closeErrBtn')?.addEventListener('click', () => {
        setOverlay('');
        if (MANIFEST.projects.length > 1) { projectSelect.value = '__hub__'; renderHub(); }
      });
      return;
    }
    setOverlay('');
  }

  activeProj = decodedProjects.get(projId);
  selectedIdx = -1;
  hubView.classList.add('hidden');
  canvasView.classList.remove('hidden');
  searchInput.disabled = false;
  commFilter.disabled = false;
  kindFilter.disabled = false;
  searchInput.value = '';
  kindFilter.value = 'all';

  commFilter.innerHTML = '<option value="all">전체 커뮤니티 (' + activeProj.comms.length + ')</option>';
  const frag = document.createDocumentFragment();
  for (const c of activeProj.comms) {
    const opt = document.createElement('option');
    opt.value = String(c[0]);
    opt.textContent = \`#\${c[0]} \${c[1]} (\${c[2]})\`;
    frag.appendChild(opt);
  }
  commFilter.appendChild(frag);
  commFilter.value = 'all';

  resizeCanvas();
  applyFilters();
  fitToView();

  if (focusNodeId) {
    const target = activeProj.nodeById.get(focusNodeId);
    if (target) {
      focusOnNode(target.idx);
      return;
    }
  }
  selectNode(-1);
}

/** 현재 프로젝트 그래프가 캔버스에 한눈에 들어오도록 카메라를 맞춘다. */
function fitToView() {
  if (!activeProj) return;
  const b = activeProj.bounds;
  const w = Math.max(120, b.maxX - b.minX + 120);
  const h = Math.max(120, b.maxY - b.minY + 120);
  const cw = Math.max(200, canvas.clientWidth);
  const ch = Math.max(200, canvas.clientHeight);
  scale = Math.max(0.03, Math.min(2.0, Math.min(cw / w, ch / h) * 0.92));
  const cx = (b.minX + b.maxX) * 0.5;
  const cy = (b.minY + b.maxY) * 0.5;
  camX = -cx * scale;
  camY = -cy * scale;
  scheduleDraw();
}

/** 특정 노드로 카메라를 이동하고 선택 상태로 전환한다. */
function focusOnNode(idx) {
  if (!activeProj || idx < 0 || idx >= activeProj.nodes.length) return;
  const n = activeProj.nodes[idx];
  if (scale < 0.85) scale = 0.85;
  camX = -n.x * scale;
  camY = -n.y * scale;
  selectNode(idx);
}

/** 검색어·커뮤니티·종류 필터를 적용해 가시 마스크를 한 번만 갱신한다. */
function applyFilters() {
  if (!activeProj) return;
  const N = activeProj.nodes.length;
  visibleMask = new Uint8Array(N);
  visibleIndices = [];
  const commVal = commFilter.value;
  const kindVal = kindFilter.value;
  const q = searchInput.value.trim().toLowerCase();

  for (let i = 0; i < N; i++) {
    const n = activeProj.nodes[i];
    if (commVal !== 'all' && String(n.community) !== commVal) continue;
    if (kindVal === 'symbols' && (n.kind === 'file' || n.kind === 'reference' || n.external)) continue;
    if (kindVal === 'file' && n.kind !== 'file') continue;
    if (q && !n.labelLower.includes(q) && !n.idLower.includes(q)) continue;
    visibleMask[i] = 1;
    visibleIndices.push(i);
  }
  statsText.textContent = \`\${activeProj.name} · 표시 \${visibleIndices.length.toLocaleString()} / \${N.toLocaleString()} 노드 · 관계 \${activeProj.links.length.toLocaleString()}개\`;
  scheduleDraw();
}

/** 캔버스 해상도를 디바이스 픽셀 비율에 맞춰 갱신한다. */
function resizeCanvas() {
  if (canvasView.classList.contains('hidden')) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
  canvas.height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
  scheduleDraw();
}

/** 연속 입력 이벤트에서 중복 프레임 렌더링을 방지한다. */
function scheduleDraw() {
  if (rafId || !activeProj) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    draw();
  });
}

/** 뷰포트 컬링·배치 드로잉·줌 LOD를 적용해 전체 심볼 그래프를 빠르게 그린다. */
function draw() {
  if (!activeProj) return;
  const dpr = window.devicePixelRatio || 1;
  const cw = canvas.clientWidth;
  const ch = canvas.clientHeight;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width * 0.5 + camX * dpr, canvas.height * 0.5 + camY * dpr);
  ctx.scale(scale * dpr, scale * dpr);

  // 현재 화면에 보이는 월드 좌표 범위를 계산해 화면 밖 요소를 스킵한다.
  const pad = 40 / Math.max(0.02, scale);
  const minX = (-cw * 0.5 - camX) / scale - pad;
  const maxX = (cw * 0.5 - camX) / scale + pad;
  const minY = (-ch * 0.5 - camY) / scale - pad;
  const maxY = (ch * 0.5 - camY) / scale + pad;

  const nodes = activeProj.nodes;
  const links = activeProj.links;
  const isLight = document.body.classList.contains('light');
  const skipContains = scale < 0.35 && links.length > 6000;
  const maxBgEdges = 25000;
  let bgEdgesDrawn = 0;

  // 0. 커뮤니티 영역 배경 원(할로)을 은은하게 그려 군집 경계를 한눈에 구분한다.
  if (activeProj.commCircles && activeProj.commCircles.length > 1 && commFilter.value === 'all') {
    for (let i = 0; i < activeProj.commCircles.length; i++) {
      const cc = activeProj.commCircles[i];
      if (cc.cx + cc.radius < minX || cc.cx - cc.radius > maxX || cc.cy + cc.radius < minY || cc.cy - cc.radius > maxY) continue;
      ctx.beginPath();
      ctx.arc(cc.cx, cc.cy, cc.radius, 0, Math.PI * 2);
      ctx.fillStyle = isLight ? 'rgba(148,163,184,0.06)' : 'rgba(148,163,184,0.05)';
      ctx.fill();
      ctx.strokeStyle = isLight ? 'rgba(148,163,184,0.22)' : 'rgba(148,163,184,0.14)';
      ctx.lineWidth = Math.max(0.8, 1.2 / Math.max(0.2, scale));
      ctx.stroke();
    }
  }

  // 1. 간선을 스타일별로 3회 배치 드로잉한다(노드 선택 시 무관한 간선은 흐리게 표시).
  const normPath = new Path2D();
  const ambigPath = new Path2D();
  const hlPath = new Path2D();
  const selectedNeighbors = new Set();

  for (let i = 0; i < links.length; i++) {
    const l = links[i];
    if (!visibleMask[l.s] || !visibleMask[l.t]) continue;
    const isHl = selectedIdx >= 0 && (l.s === selectedIdx || l.t === selectedIdx);
    if (isHl) {
      selectedNeighbors.add(l.s === selectedIdx ? l.t : l.s);
      const a = nodes[l.s], b = nodes[l.t];
      hlPath.moveTo(a.x, a.y);
      hlPath.lineTo(b.x, b.y);
      continue;
    }
    if (skipContains && l.isContains) continue;
    if (bgEdgesDrawn >= maxBgEdges) continue;
    const a = nodes[l.s], b = nodes[l.t];
    if ((a.x < minX && b.x < minX) || (a.x > maxX && b.x > maxX) || (a.y < minY && b.y < minY) || (a.y > maxY && b.y > maxY)) continue;
    if (l.isAmbiguous) {
      ambigPath.moveTo(a.x, a.y);
      ambigPath.lineTo(b.x, b.y);
    } else {
      normPath.moveTo(a.x, a.y);
      normPath.lineTo(b.x, b.y);
    }
    bgEdgesDrawn++;
  }

  const edgeDim = selectedIdx >= 0 ? 0.35 : 1.0;
  ctx.lineWidth = Math.max(0.5, 0.9 / Math.max(0.3, scale));
  ctx.strokeStyle = \`rgba(148,163,184,\${(0.16 * edgeDim).toFixed(2)})\`;
  ctx.stroke(normPath);
  ctx.strokeStyle = \`rgba(244,63,94,\${(0.28 * edgeDim).toFixed(2)})\`;
  ctx.stroke(ambigPath);
  if (selectedIdx >= 0) {
    ctx.lineWidth = Math.max(1.5, 2.2 / Math.max(0.3, scale));
    ctx.strokeStyle = '#38bdf8';
    ctx.stroke(hlPath);
  }

  // 2. 화면 내 노드를 팔레트 색별로 배치 드로잉한다(노드 선택 시 비연결 노드는 흐리게 처리).
  const palLen = MANIFEST.palette.length;
  const dimBuckets = Array.from({ length: palLen }, () => []);
  const brightBuckets = Array.from({ length: palLen }, () => []);
  const inViewNodes = [];
  for (let k = 0; k < visibleIndices.length; k++) {
    const idx = visibleIndices[k];
    const n = nodes[idx];
    if (n.x < minX || n.x > maxX || n.y < minY || n.y > maxY) continue;
    const isFocused = selectedIdx < 0 || idx === selectedIdx || idx === hoverIdx || selectedNeighbors.has(idx);
    (isFocused ? brightBuckets : dimBuckets)[Math.abs(n.community) % palLen].push(n);
    inViewNodes.push(n);
  }

  const useFastDots = scale < 0.22 && inViewNodes.length > 1500;
  const drawNodeBuckets = (buckets, alpha) => {
    ctx.globalAlpha = alpha;
    for (let b = 0; b < palLen; b++) {
      const list = buckets[b];
      if (!list.length) continue;
      ctx.fillStyle = MANIFEST.palette[b];
      if (useFastDots) {
        for (let i = 0; i < list.length; i++) {
          const n = list[i];
          const sz = n.r * 1.5;
          ctx.fillRect(n.x - sz * 0.5, n.y - sz * 0.5, sz, sz);
        }
      } else {
        ctx.beginPath();
        for (let i = 0; i < list.length; i++) {
          const n = list[i];
          ctx.moveTo(n.x + n.r, n.y);
          ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        }
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  };
  if (selectedIdx >= 0) drawNodeBuckets(dimBuckets, 0.22);
  drawNodeBuckets(brightBuckets, 1.0);

  if (hoverIdx >= 0 && hoverIdx !== selectedIdx && visibleMask[hoverIdx]) {
    const hn = nodes[hoverIdx];
    ctx.beginPath();
    ctx.arc(hn.x, hn.y, hn.r + 2 / Math.max(0.3, scale), 0, Math.PI * 2);
    ctx.lineWidth = 2 / Math.max(0.3, scale);
    ctx.strokeStyle = '#f8fafc';
    ctx.stroke();
  }
  if (selectedIdx >= 0 && visibleMask[selectedIdx]) {
    const sn = nodes[selectedIdx];
    ctx.beginPath();
    ctx.arc(sn.x, sn.y, sn.r + 2.5 / Math.max(0.3, scale), 0, Math.PI * 2);
    ctx.lineWidth = 2.5 / Math.max(0.3, scale);
    ctx.strokeStyle = '#38bdf8';
    ctx.stroke();
  }

  // 3. 화면 좌표 기준 AABB 충돌 검사 + 축약 라벨 + 반투명 필로 텍스트가 절대 겹치지 않게 그린다.
  ctx.restore();
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textBaseline = 'middle';

  const placedBoxes = [];
  const labeled = new Set();
  const labelBg = isLight ? 'rgba(255,255,255,0.86)' : 'rgba(15,23,42,0.82)';
  const labelFg = isLight ? '#0f172a' : '#f1f5f9';

  const tryDrawLabel = (n, force) => {
    if (labeled.has(n.idx)) return false;
    const text = n.label.length > 26 ? n.label.slice(0, 24) + '…' : n.label;
    const sx = cw * 0.5 + camX + n.x * scale + n.r * scale + 5;
    const sy = ch * 0.5 + camY + n.y * scale;
    if (sx < -20 || sx > cw + 20 || sy < -10 || sy > ch + 10) return false;
    const tw = ctx.measureText(text).width;
    const bx = sx - 3, by = sy - 9, bw = tw + 6, bh = 18;
    if (!force) {
      for (let i = 0; i < placedBoxes.length; i++) {
        const p = placedBoxes[i];
        if (bx < p.x + p.w + 4 && bx + bw + 4 > p.x && by < p.y + p.h + 3 && by + bh + 3 > p.y) {
          return false;
        }
      }
    }
    labeled.add(n.idx);
    placedBoxes.push({ x: bx, y: by, w: bw, h: bh });
    ctx.fillStyle = labelBg;
    ctx.fillRect(bx, by, bw, bh);
    ctx.fillStyle = labelFg;
    ctx.fillText(text, sx, sy);
    return true;
  };

  if (selectedIdx >= 0 && visibleMask[selectedIdx]) {
    tryDrawLabel(nodes[selectedIdx], true);
    let nbCount = 0;
    for (const nbIdx of selectedNeighbors) {
      if (nbCount >= 25) break;
      if (visibleMask[nbIdx] && tryDrawLabel(nodes[nbIdx], false)) nbCount++;
    }
  }
  if (hoverIdx >= 0 && visibleMask[hoverIdx]) {
    tryDrawLabel(nodes[hoverIdx], true);
  }

  const hasSearch = searchInput.value.trim().length > 0;
  if (hasSearch && inViewNodes.length <= 150) {
    for (let i = 0; i < inViewNodes.length; i++) tryDrawLabel(inViewNodes[i], false);
  } else if (scale >= 0.45) {
    inViewNodes.sort((a, b) => b.deg - a.deg);
    let drawn = 0;
    for (let i = 0; i < inViewNodes.length && drawn < 60; i++) {
      if (tryDrawLabel(inViewNodes[i], false)) drawn++;
    }
  } else {
    let hubCount = 0;
    for (let i = 0; i < activeProj.communityHubs.length && hubCount < 35; i++) {
      const idx = activeProj.communityHubs[i];
      if (!visibleMask[idx]) continue;
      if (tryDrawLabel(nodes[idx], false)) hubCount++;
    }
  }

  ctx.restore();
}

/** 노드의 상세 정보와 페이징된 인·아웃 관계를 우측 인스펙터에 표시한다. */
function selectNode(idx) {
  selectedIdx = idx;
  if (!activeProj || idx < 0) {
    nodeDetails.textContent = '노드를 클릭하거나 검색하면 상세 연결과 소스 위치를 표시합니다.';
    scheduleDraw();
    return;
  }
  const n = activeProj.nodes[idx];
  const outIds = activeProj.outAdj[idx];
  const inIds = activeProj.inAdj[idx];
  const remoteSummary = n.remoteProj ? projSummaryById.get(n.remoteProj) : null;

  nodeDetails.innerHTML = \`
    <div>
      <span class="badge">\${escapeHtml(n.kind)}</span>
      <span class="badge">커뮤니티 #\${n.community}: \${escapeHtml(n.community_name)}</span>
      \${remoteSummary ? \`<span class="badge badge-remote">타 프로젝트: \${escapeHtml(remoteSummary.name)}</span>\` : ''}
    </div>
    <div style="margin-top:6px;font-weight:600;word-break:break-all;">\${escapeHtml(n.label)}</div>
    <div style="font-size:11px;color:var(--muted);margin-top:2px;word-break:break-all;">ID: \${escapeHtml(n.id)}</div>
    <div style="font-size:11px;color:var(--muted);">위치: \${escapeHtml(n.source_file || '외부/미해결')} \${escapeHtml(n.source_location || '')}</div>
    \${remoteSummary ? \`<button id="jumpRemoteBtn" type="button" style="margin-top:8px;width:100%;">\${escapeHtml(remoteSummary.name)} 프로젝트에서 열기 →</button>\` : ''}
    <h2 style="margin-top:10px;">나가는 관계 (\${outIds.length.toLocaleString()})</h2>
    <ul id="outList"></ul>
    <button id="outMoreBtn" class="more-btn hidden" type="button"></button>
    <h2 style="margin-top:10px;">들어오는 관계 (\${inIds.length.toLocaleString()})</h2>
    <ul id="inList"></ul>
    <button id="inMoreBtn" class="more-btn hidden" type="button"></button>
  \`;

  document.getElementById('jumpRemoteBtn')?.addEventListener('click', () => {
    openProject(n.remoteProj, n.id);
  });

  /** 연결 수가 수천 개인 허브 노드에서도 DOM 프리징이 없도록 100건씩 분할 렌더링한다. */
  const renderEdgeList = (listEl, moreBtn, edgeIndices, isOut) => {
    if (!edgeIndices.length) {
      listEl.innerHTML = '<li>없음</li>';
      return;
    }
    let offset = 0;
    const pageSize = 100;
    const appendPage = () => {
      const frag = document.createDocumentFragment();
      const end = Math.min(edgeIndices.length, offset + pageSize);
      for (let i = offset; i < end; i++) {
        const l = activeProj.links[edgeIndices[i]];
        const peerIdx = isOut ? l.t : l.s;
        const peer = activeProj.nodes[peerIdx];
        const li = document.createElement('li');
        li.textContent = \`[\${l.rel}] \${isOut ? '→' : '←'} \${peer.id} (\${l.conf})\`;
        li.addEventListener('click', () => focusOnNode(peerIdx));
        frag.appendChild(li);
      }
      listEl.appendChild(frag);
      offset = end;
      if (offset < edgeIndices.length) {
        moreBtn.textContent = \`더 보기 (\${(edgeIndices.length - offset).toLocaleString()}건 남음)\`;
        moreBtn.classList.remove('hidden');
      } else {
        moreBtn.classList.add('hidden');
      }
    };
    moreBtn.addEventListener('click', appendPage);
    appendPage();
  };

  renderEdgeList(document.getElementById('outList'), document.getElementById('outMoreBtn'), outIds, true);
  renderEdgeList(document.getElementById('inList'), document.getElementById('inMoreBtn'), inIds, false);
  scheduleDraw();
}

/** 공간 그리드에서 월드 좌표에 가장 가까운 가시 노드를 O(1)로 찾는다. */
function hitTestNode(wx, wy) {
  if (!activeProj) return -1;
  const cs = activeProj.cellSize;
  const gx = Math.floor(wx / cs);
  const gy = Math.floor(wy / cs);
  const hitRadius = Math.max(10, 14 / Math.max(0.25, scale));
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const bucket = activeProj.grid.get((gx + dx) + ',' + (gy + dy));
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        const idx = bucket[i];
        if (!visibleMask[idx]) continue;
        const n = activeProj.nodes[idx];
        const d = Math.hypot(n.x - wx, n.y - wy);
        const maxR = Math.max(hitRadius, n.r + 4 / Math.max(0.3, scale));
        if (d <= maxR && d < bestDist) {
          bestDist = d;
          bestIdx = idx;
        }
      }
    }
  }
  return bestIdx;
}

canvas.addEventListener('mousedown', e => {
  if (!activeProj) return;
  const rect = canvas.getBoundingClientRect();
  const wx = (e.clientX - rect.left - canvas.clientWidth * 0.5 - camX) / scale;
  const wy = (e.clientY - rect.top - canvas.clientHeight * 0.5 - camY) / scale;
  const hit = hitTestNode(wx, wy);
  if (hit >= 0) {
    dragIdx = hit;
    selectNode(hit);
  } else {
    isPanning = true;
    startX = e.clientX - camX;
    startY = e.clientY - camY;
  }
});

window.addEventListener('mousemove', e => {
  if (!activeProj) return;
  const rect = canvas.getBoundingClientRect();
  if (dragIdx >= 0) {
    const n = activeProj.nodes[dragIdx];
    n.x = (e.clientX - rect.left - canvas.clientWidth * 0.5 - camX) / scale;
    n.y = (e.clientY - rect.top - canvas.clientHeight * 0.5 - camY) / scale;
    tooltip.classList.add('hidden');
    scheduleDraw();
  } else if (isPanning) {
    camX = e.clientX - startX;
    camY = e.clientY - startY;
    tooltip.classList.add('hidden');
    scheduleDraw();
  } else if (e.target === canvas) {
    const wx = (e.clientX - rect.left - canvas.clientWidth * 0.5 - camX) / scale;
    const wy = (e.clientY - rect.top - canvas.clientHeight * 0.5 - camY) / scale;
    const hit = hitTestNode(wx, wy);
    if (hit !== hoverIdx) {
      hoverIdx = hit;
      canvas.style.cursor = hit >= 0 ? 'pointer' : 'grab';
      scheduleDraw();
    }
    if (hit >= 0) {
      const n = activeProj.nodes[hit];
      tooltip.innerHTML = \`<strong>\${escapeHtml(n.label)}</strong> <span style="color:var(--muted);">(\${escapeHtml(n.kind)})</span><div style="font-size:11px;color:var(--muted);margin-top:2px;">\${escapeHtml(n.source_file || '외부/미해결')} \${escapeHtml(n.source_location || '')}</div>\`;
      tooltip.style.left = Math.min(canvas.clientWidth - 260, Math.max(8, e.clientX - rect.left + 14)) + 'px';
      tooltip.style.top = Math.min(canvas.clientHeight - 70, Math.max(8, e.clientY - rect.top + 14)) + 'px';
      tooltip.classList.remove('hidden');
    } else {
      tooltip.classList.add('hidden');
    }
  } else if (hoverIdx >= 0) {
    hoverIdx = -1;
    tooltip.classList.add('hidden');
    scheduleDraw();
  }
});

window.addEventListener('mouseup', () => {
  if (dragIdx >= 0 && activeProj) rebuildSpatialGrid(activeProj);
  dragIdx = -1;
  isPanning = false;
});

canvas.addEventListener('wheel', e => {
  if (!activeProj) return;
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left - canvas.clientWidth * 0.5;
  const my = e.clientY - rect.top - canvas.clientHeight * 0.5;
  const prevScale = scale;
  scale = Math.max(0.02, Math.min(6, scale * (e.deltaY < 0 ? 1.15 : 0.87)));
  // 마우스 커서 위치를 기준으로 확대·축소해 시점이 튀지 않게 한다.
  const ratio = scale / prevScale;
  camX = mx - (mx - camX) * ratio;
  camY = my - (my - camY) * ratio;
  scheduleDraw();
}, { passive: false });

window.addEventListener('resize', resizeCanvas);

let searchTimer = 0;
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(applyFilters, 80);
});
searchInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && activeProj && visibleIndices.length > 0) {
    focusOnNode(visibleIndices[0]);
  }
});
commFilter.addEventListener('change', applyFilters);
kindFilter.addEventListener('change', applyFilters);
projectSelect.addEventListener('change', () => openProject(projectSelect.value));
document.getElementById('resetBtn').addEventListener('click', fitToView);
document.getElementById('themeBtn').addEventListener('click', () => {
  document.body.classList.toggle('light');
  scheduleDraw();
});

// 프로젝트 선택 드롭다운을 초기화하고 단일 프로젝트면 즉시 열고 다중 프로젝트면 허브를 표시한다.
if (MANIFEST.projects.length > 1) {
  const hubOpt = document.createElement('option');
  hubOpt.value = '__hub__';
  hubOpt.textContent = \`프로젝트 개요 Hub (\${MANIFEST.projects.length}개)\`;
  projectSelect.appendChild(hubOpt);
}
for (const p of MANIFEST.projects) {
  const opt = document.createElement('option');
  opt.value = p.id;
  opt.textContent = \`\${p.name} (\${p.nodeCount.toLocaleString()})\`;
  projectSelect.appendChild(opt);
}

if (MANIFEST.projects.length === 1) {
  openProject(MANIFEST.projects[0].id);
} else {
  projectSelect.value = '__hub__';
  renderHub();
}
</script>
</body>
</html>`;
}
