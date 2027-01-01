import { publishSnapshot } from './publish';
import * as fs from 'fs';
import * as path from 'path';
import { GraphData, Position, Range, Relation, SymbolInfo } from '../common/types';
import languages from '../common/languages.json';

const VALID_SYMBOL_KINDS = new Set(['class', 'function', 'method', 'module', 'interface', 'variable']);

/** 줄·열 위치 객체가 음이 아닌 정수 좌표를 가지는지 검사한다. */
function isPosition(value: unknown): value is Position {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const pos = value as Record<string, unknown>;
    return Number.isInteger(pos.line) && (pos.line as number) >= 0 &&
        Number.isInteger(pos.character) && (pos.character as number) >= 0;
}

/** 시작·끝 위치 범위 객체의 내부 구조를 검사한다. */
function isRange(value: unknown): value is Range {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const range = value as Record<string, unknown>;
    return isPosition(range.start) && isPosition(range.end);
}

/** 심볼 레코드의 키 일치, 종류, 언어, 필수 위치 정보를 검증한다. */
function isSymbolRecord(value: unknown): value is Record<string, SymbolInfo> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
        Object.entries(value).every(([id, symbol]) => symbol && typeof symbol === 'object' && !Array.isArray(symbol) &&
            symbol.id === id &&
            typeof symbol.name === 'string' &&
            typeof symbol.filePath === 'string' &&
            VALID_SYMBOL_KINDS.has(symbol.kind) &&
            typeof symbol.language === 'string' &&
            Object.prototype.hasOwnProperty.call(languages, symbol.language) &&
            isRange(symbol.range) &&
            (symbol.documentation === undefined || typeof symbol.documentation === 'string') &&
            (symbol.exportNames === undefined || Array.isArray(symbol.exportNames) && symbol.exportNames.every((name: unknown) => typeof name === 'string'))));
}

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
        const pid = Number(raw.split(':')[0]);
        if (!raw || !Number.isInteger(pid) || pid <= 0) {
            // 방금 생성되어 PID를 기록 중인 잠금은 최근 5초 이내면 활성 상태로 본다.
            return Date.now() - fs.statSync(lockPath).mtimeMs < 5000;
        }
        if (pid === process.pid) return true;
        process.kill(pid, 0);
        return true;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return false;
        return code === 'EPERM';
    }
}

/** 오래된 잠금 파일 복구를 단일 프로세스로 직렬화해 새 잠금을 잘못 지우는 경쟁 조건을 막는다. */
function tryAcquireLockWithRecovery(lockPath: string, lockToken: string): number {
    try {
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeSync(fd, lockToken);
        return fd;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const busyError = () => new Error(`이미 그래프를 생성 중입니다. 비정상 종료 후라면 잠금을 확인하세요: ${lockPath}`);
    if (isLockOwnerAlive(lockPath)) throw busyError();

    const recoverPath = `${lockPath}.recover`;
    const recoverToken = `${process.pid}:recover:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    let recoverFd: number;
    try {
        recoverFd = fs.openSync(recoverPath, 'wx');
        fs.writeSync(recoverFd, recoverToken);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (isLockOwnerAlive(recoverPath)) throw busyError();
        try { fs.unlinkSync(recoverPath); } catch { throw busyError(); }
        try {
            recoverFd = fs.openSync(recoverPath, 'wx');
            fs.writeSync(recoverFd, recoverToken);
        } catch {
            throw busyError();
        }
    }

    try {
        if (isLockOwnerAlive(lockPath)) throw busyError();
        try { fs.unlinkSync(lockPath); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw busyError();
        }
        try {
            const fd = fs.openSync(lockPath, 'wx');
            fs.writeSync(fd, lockToken);
            return fd;
        } catch {
            throw busyError();
        }
    } finally {
        try { fs.closeSync(recoverFd); } catch { /* 무시 */ }
        try {
            if (fs.readFileSync(recoverPath, 'utf8').trim() === recoverToken) {
                fs.unlinkSync(recoverPath);
            }
        } catch { /* 정리 완료 */ }
    }
}

/** 해석 결과와 원시 관계에 동일한 캐시 입력 검증을 적용한다. */
function isRelationRecord(value: unknown): value is Record<string, Relation> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
        Object.entries(value).every(([id, relation]) => relation && typeof relation === 'object' && !Array.isArray(relation) &&
            relation.id === id &&
            typeof relation.sourceId === 'string' && typeof relation.targetId === 'string' &&
            (relation.confidenceScore === undefined || (typeof relation.confidenceScore === 'number' && Number.isFinite(relation.confidenceScore))) &&
            (relation.range === undefined || isRange(relation.range)) &&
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

    /** 확장과 MCP가 같은 프로젝트 산출물을 동시에 쓰지 못하게 배타 잠금을 직렬화해 관리한다. */
    public async withLock<T>(action: () => Promise<T>): Promise<T> {
        this.assertSafeOutputPaths();
        fs.mkdirSync(this.paths.outputDir, { recursive: true });
        const lockPath = this.paths.lockPath;
        const lockToken = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
        const lock = tryAcquireLockWithRecovery(lockPath, lockToken);
        try {
            return await action();
        } finally {
            try { fs.closeSync(lock); } catch { /* 무시 */ }
            try {
                if (fs.readFileSync(lockPath, 'utf8').trim() === lockToken) {
                    fs.unlinkSync(lockPath);
                }
            } catch { /* 정리 완료 */ }
        }
    }

    /** 기존 캐시를 보존하면서 완성된 JSON으로 원자적 교체한다. */
    public async save(data: GraphData): Promise<void> {
        fs.mkdirSync(path.dirname(this.paths.cachePath), { recursive: true });
        await publishSnapshot(this.paths.cachePath, JSON.stringify(data));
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
            if (data && data.version === '1.0' && data.cleared === true) {
                return { status: 'missing', data: null, activeFile };
            }
            if (data && data.version === '1.0' && data.symbols && data.relations &&
                (data.extractionVersion === undefined || typeof data.extractionVersion === 'string') &&
                (data.sourcePolicyFingerprint === undefined || typeof data.sourcePolicyFingerprint === 'string') &&
                (data.sourcePolicyInputs === undefined || Array.isArray(data.sourcePolicyInputs) && data.sourcePolicyInputs.every(file => typeof file === 'string')) &&
                (data.includeExternal === undefined || typeof data.includeExternal === 'boolean') &&
                (data.files === undefined || Array.isArray(data.files) && data.files.every(file => typeof file === 'string')) &&
                (data.parseErrorFiles === undefined || Array.isArray(data.parseErrorFiles) && data.parseErrorFiles.every(file => typeof file === 'string')) &&
                (data.fileStamps === undefined || (typeof data.fileStamps === 'object' && data.fileStamps !== null && !Array.isArray(data.fileStamps) &&
                    Object.values(data.fileStamps).every(s => s && typeof s.mtimeMs === 'number' && typeof s.size === 'number'))) &&
                isSymbolRecord(data.symbols) &&
                isRelationRecord(data.relations) &&
                (data.extractedRelations === undefined || isRelationRecord(data.extractedRelations))) {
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

    /** 이전 캐시로 되돌아가지 않도록 명시적 초기화 스냅샷을 기록한다. */
    public async clear(): Promise<void> {
        await this.save({ version: '1.0', cleared: true, symbols: {}, relations: {} });
    }
}

/** 기존 호출자 호환을 유지하는 프로젝트 캐시 별칭이다. */
export class GraphCache extends GraphWorkspaceStore {}
