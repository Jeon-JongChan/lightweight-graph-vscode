import * as fs from 'fs';
import * as path from 'path';
import { GraphData, Relation } from '../common/types';

/** 프로젝트 그래프 산출물(.tools/.graphify)의 모든 표준 경로 집합이다. */
export interface GraphArtifactPaths {
    outputDir: string;
    cachePath: string;
    legacyCachePath: string;
    graphPath: string;
    reportPath: string;
    htmlPath: string;
    htmlDataDir: string;
    lockPath: string;
}

/** 캐시 로드 결과(정상·미존재·손상 구분)를 표현한다. */
export interface CacheLoadResult {
    status: 'loaded' | 'missing' | 'corrupt';
    data: GraphData | null;
    activeFile: string | null;
}

/** 임시 파일에 기록한 뒤 이름으로 교체해 산출물이 부분 기록 상태로 남지 않게 한다. */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.tmp`;
    await fs.promises.writeFile(temporaryPath, content, 'utf8');
    await fs.promises.rename(temporaryPath, filePath);
}

/** 동기 경로(캐시 저장 등)에서 사용하는 원자적 파일 쓰기이다. */
export function writeFileAtomicSync(filePath: string, content: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.tmp`;
    fs.writeFileSync(temporaryPath, content, 'utf8');
    fs.renameSync(temporaryPath, filePath);
}

/** 잠금 파일에 기록된 소유 프로세스가 현재 살아있는지 확인한다. */
function isLockOwnerAlive(lockPath: string): boolean {
    try {
        const raw = fs.readFileSync(lockPath, 'utf8').trim();
        const pid = Number(raw);
        if (!raw || !Number.isInteger(pid) || pid <= 0) {
            // 방금 생성되어 PID를 기록 중인 잠금은 최근 5초 이내면 활성 상태로 본다.
            return Date.now() - fs.statSync(lockPath).mtimeMs < 5000;
        }
        if (pid === process.pid) return true;
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/** 해석 결과와 원시 관계에 동일한 캐시 입력 검증을 적용한다. */
function isRelationRecord(value: unknown): value is Record<string, Relation> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
        Object.entries(value).every(([id, relation]) => relation && relation.id === id &&
            typeof relation.sourceId === 'string' && typeof relation.targetId === 'string' &&
            (relation.receiver === undefined || typeof relation.receiver === 'string') &&
            (relation.bindingScope === undefined || typeof relation.bindingScope === 'string') &&
            (relation.lexicalBinding === undefined || typeof relation.lexicalBinding === 'string') &&
            [relation.bindings, relation.reexports].every(names => names === undefined || (names && typeof names === 'object' && !Array.isArray(names) &&
                Object.values(names).every(name => typeof name === 'string'))) &&
            ['call', 'import', 'inherit', 'implement', 'reference'].includes(relation.kind) &&
            ['EXTRACTED', 'RESOLVED', 'INFERRED', 'UNRESOLVED'].includes(relation.certainty)));
}

/** 프로젝트 그래프 산출물 경로·잠금·캐시 입출력의 단일 관리 주체(SPM)이다. */
export class GraphWorkspaceStore {
    private readonly paths: GraphArtifactPaths;

    /** 워크스페이스 루트 기준 산출물 경로 집합을 초기화한다. */
    constructor(private readonly workspaceRoot: string) {
        const outputDir = path.join(workspaceRoot, '.tools', '.graphify');
        this.paths = {
            outputDir,
            cachePath: path.join(outputDir, 'graph-cache.json'),
            legacyCachePath: path.join(workspaceRoot, '.mcp', 'graph-cache.json'),
            graphPath: path.join(outputDir, 'graph.json'),
            reportPath: path.join(outputDir, 'GRAPH_REPORT.md'),
            htmlPath: path.join(outputDir, 'graph.html'),
            htmlDataDir: path.join(outputDir, 'graph-data'),
            lockPath: path.join(outputDir, 'index.lock')
        };
    }

    /** 산출물 경로 집합의 읽기 전용 사본을 반환한다. */
    public getPaths(): Readonly<GraphArtifactPaths> {
        return { ...this.paths };
    }

    /** 생성·삭제 대상인 새 캐시 경로를 반환한다. */
    public getCachePath(): string {
        return this.paths.cachePath;
    }

    /** 실제로 존재하는 활성 캐시 파일 경로(새 경로 우선, 구 경로 폴백)를 반환한다. */
    public getActiveCacheFile(): string | null {
        if (fs.existsSync(this.paths.cachePath)) return this.paths.cachePath;
        if (fs.existsSync(this.paths.legacyCachePath)) return this.paths.legacyCachePath;
        return null;
    }

    /** 산출물 디렉터리의 심볼릭 링크를 통한 프로젝트 외부 쓰기를 차단한다. */
    public assertSafeOutputPaths(): void {
        if (!path.isAbsolute(this.workspaceRoot) || !fs.statSync(this.workspaceRoot).isDirectory()) {
            throw new Error('색인 대상은 존재하는 프로젝트의 절대 경로여야 합니다.');
        }
        for (const target of [path.join(this.workspaceRoot, '.tools'), this.paths.outputDir, this.paths.htmlDataDir]) {
            if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
                throw new Error(`산출물 경로에 심볼릭 링크를 사용할 수 없습니다: ${target}`);
            }
        }
    }

    /** 확장과 MCP가 같은 프로젝트 산출물을 동시에 쓰지 못하게 배타 잠금을 관리한다. */
    public async withLock<T>(action: () => Promise<T>): Promise<T> {
        this.assertSafeOutputPaths();
        fs.mkdirSync(this.paths.outputDir, { recursive: true });
        const lockPath = this.paths.lockPath;
        let lock: number;
        try {
            lock = fs.openSync(lockPath, 'wx');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                if (!isLockOwnerAlive(lockPath)) {
                    try { fs.unlinkSync(lockPath); } catch { /* 경쟁 삭제 무시 */ }
                    try {
                        lock = fs.openSync(lockPath, 'wx');
                    } catch {
                        throw new Error(`이미 그래프를 생성 중입니다. 비정상 종료 후라면 잠금을 확인하세요: ${lockPath}`);
                    }
                } else {
                    throw new Error(`이미 그래프를 생성 중입니다. 비정상 종료 후라면 잠금을 확인하세요: ${lockPath}`);
                }
            } else {
                throw error;
            }
        }
        try {
            fs.writeSync(lock, String(process.pid));
            return await action();
        } finally {
            fs.closeSync(lock);
            try { fs.unlinkSync(lockPath); } catch { /* 정리 완료 */ }
        }
    }

    /** 기존 캐시를 보존하면서 완성된 JSON으로 원자적 교체한다. */
    public async save(data: GraphData): Promise<void> {
        // 기계가 읽는 캐시이므로 들여쓰기를 생략해 대형 그래프의 직렬화 시간과 파일 크기를 줄인다.
        writeFileAtomicSync(this.paths.cachePath, JSON.stringify(data));
    }

    /** 캐시 파일의 존재 여부와 구조 유효성을 구분해 읽는다(손상 시 기존 메모리 그래프 보존 지원). */
    public async loadDetailed(): Promise<CacheLoadResult> {
        const activeFile = this.getActiveCacheFile();
        if (!activeFile) {
            return { status: 'missing', data: null, activeFile: null };
        }
        try {
            const content = await fs.promises.readFile(activeFile, 'utf-8');
            const data = JSON.parse(content) as GraphData;
            if (data && data.version === '1.0' && data.symbols && data.relations &&
                (data.extractionVersion === undefined || typeof data.extractionVersion === 'string') &&
                (data.sourcePolicyFingerprint === undefined || typeof data.sourcePolicyFingerprint === 'string') &&
                (data.sourcePolicyInputs === undefined || Array.isArray(data.sourcePolicyInputs) && data.sourcePolicyInputs.every(file => typeof file === 'string')) &&
                (data.includeExternal === undefined || typeof data.includeExternal === 'boolean') &&
                (data.files === undefined || Array.isArray(data.files) && data.files.every(file => typeof file === 'string')) &&
                (data.parseErrorFiles === undefined || Array.isArray(data.parseErrorFiles) && data.parseErrorFiles.every(file => typeof file === 'string')) &&
                (data.fileStamps === undefined || (typeof data.fileStamps === 'object' && data.fileStamps !== null && !Array.isArray(data.fileStamps) &&
                    Object.values(data.fileStamps).every(s => s && typeof s.mtimeMs === 'number' && typeof s.size === 'number'))) &&
                typeof data.symbols === 'object' && !Array.isArray(data.symbols) &&
                isRelationRecord(data.relations) &&
                (data.extractedRelations === undefined || isRelationRecord(data.extractedRelations)) &&
                Object.values(data.symbols).every(symbol => symbol && typeof symbol.id === 'string' &&
                    (symbol.exportNames === undefined || Array.isArray(symbol.exportNames) && symbol.exportNames.every(name => typeof name === 'string')) &&
                    typeof symbol.name === 'string' && typeof symbol.filePath === 'string')) {
                return { status: 'loaded', data, activeFile };
            }
            console.error('Graph MCP: 캐시 형식이 올바르지 않습니다. 다시 생성하세요.');
            return { status: 'corrupt', data: null, activeFile };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return { status: 'missing', data: null, activeFile: null };
            }
            console.error('Graph MCP: 캐시를 읽지 못했습니다.', error);
            return { status: 'corrupt', data: null, activeFile };
        }
    }

    /** 새 캐시가 없을 때만 이전 경로를 읽고 잘못된 구조를 거부한다. */
    public async load(): Promise<GraphData | null> {
        const result = await this.loadDetailed();
        return result.data;
    }

    /** 이전 캐시로 되돌아가지 않도록 빈 스냅샷으로 초기화한다. */
    public async clear(): Promise<void> {
        await this.save({ version: '1.0', symbols: {}, relations: {} });
    }
}

/** 기존 호출자 호환을 유지하는 프로젝트 캐시 별칭이다. */
export class GraphCache extends GraphWorkspaceStore {}
