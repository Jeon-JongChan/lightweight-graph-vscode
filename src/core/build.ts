import * as fs from 'fs';
import * as path from 'path';
import { GraphIndex } from '../storage/index';
import { GraphWorkspaceStore } from '../storage/cache';
import { MAX_FILE_SIZE_BYTES } from '../common/config';
import { CodeParser } from './parser';
import { writeGraphExport } from '../storage/export';
import { SCOPE_NAME, SourcePolicy } from './source-policy';

/** `.graphifyignore`의 단일 무시 규칙을 표현한다. */
interface IgnoreRule {
    negated: boolean;
    dirOnly: boolean;
    matchSelf: RegExp;
    matchDescendant: RegExp;
}

/** 글롭 패턴 문자열을 정규식 본문으로 변환한다. */
function globToRegexSource(pattern: string): string {
    let out = '';
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '*') {
            if (pattern[i + 1] === '*') {
                if (pattern[i + 2] === '/') {
                    out += '(?:.*/)?';
                    i += 2;
                } else {
                    out += '.*';
                    i += 1;
                }
            } else {
                out += '[^/]*';
            }
        } else if (ch === '?') {
            out += '[^/]';
        } else if (/[\\^$+?.()|[\]{}]/.test(ch)) {
            out += `\\${ch}`;
        } else {
            out += ch;
        }
    }
    return out;
}

/** `.graphifyignore` 규칙을 해석해 프로젝트 상대 경로의 제외 여부를 판별한다. */
export class IgnoreMatcher {
    private readonly rules: IgnoreRule[] = [];
    public readonly hasNegations: boolean;

    /** 원시 `.graphifyignore` 텍스트에서 유효한 규칙 목록을 컴파일한다. */
    constructor(content: string = '') {
        let negations = false;
        const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
        for (const rawLine of lines) {
            const trimmed = rawLine.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            let pattern = trimmed.replace(/\\/g, '/');
            const negated = pattern.startsWith('!');
            if (negated) pattern = pattern.slice(1);
            const anchored = pattern.startsWith('/');
            if (anchored) pattern = pattern.slice(1);
            const dirOnly = pattern.endsWith('/');
            if (dirOnly) pattern = pattern.replace(/\/+$/, '');
            if (!pattern) continue;
            if (negated) negations = true;

            // 선행 `/`가 없는 규칙(예: `bin/`, `public/smdp/`)은 혼합 워크스페이스의 하위 프로젝트 경로에서도 동작해야 한다.
            const prefix = anchored ? '^' : '(?:^|/)';
            const body = globToRegexSource(pattern);
            this.rules.push({
                negated,
                dirOnly,
                matchSelf: new RegExp(`${prefix}${body}$`),
                matchDescendant: new RegExp(`${prefix}${body}/`)
            });
        }
        this.hasNegations = negations;
    }

    /** POSIX 상대 경로가 무시 규칙에 해당하는지 마지막 매칭 규칙 기준으로 판별한다. */
    public ignores(relPath: string, isDirectory: boolean): boolean {
        if (this.rules.length === 0) return false;
        const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
        if (!norm) return false;
        let ignored = false;
        for (const rule of this.rules) {
            const matched = rule.dirOnly
                ? (isDirectory ? (rule.matchSelf.test(norm) || rule.matchDescendant.test(norm)) : rule.matchDescendant.test(norm))
                : (rule.matchSelf.test(norm) || rule.matchDescendant.test(norm));
            if (matched) ignored = !rule.negated;
        }
        return ignored;
    }
}

/** 프로젝트 루트의 `.graphifyignore`를 읽어 매처를 생성한다. 파일이 없으면 빈 매처를 반환한다. */
export function loadIgnoreMatcher(root: string): IgnoreMatcher {
    // shortcut: 워크스페이스 루트 `.graphifyignore`만 읽는다. 하위 폴더별 개별 `.graphifyignore`가 필요해지면 디렉터리 스택으로 확장한다.
    const ignorePath = path.join(root, '.graphifyignore');
    try {
        if (fs.existsSync(ignorePath) && fs.statSync(ignorePath).isFile()) {
            return new IgnoreMatcher(fs.readFileSync(ignorePath, 'utf8'));
        }
    } catch {
        // 읽기 권한 오류 등은 기본 제외 규칙만으로 계속 진행한다.
    }
    return new IgnoreMatcher();
}

/** 실시간 감시(Watch) 동작 모드다. */
export type WatchMode = 'off' | 'fs' | 'external-only' | 'error';

/** 실시간 감시(Watch) 동작 옵션이다. */
export interface WatchOptions {
    onProgress?: ReportProgress;
    debounceMs?: number;
    allowExternalOnly?: boolean;
    onRebuildStart?: (changedFiles: string[]) => void;
    onRebuildDone?: (result: Awaited<ReturnType<typeof buildProjectIndex>>) => void;
    onRebuildError?: (error: unknown) => void;
    onWatchError?: (error: unknown) => void;
}

/** 확장과 MCP가 같은 프로젝트의 캐시를 동시에 쓰지 못하게 GraphWorkspaceStore 배타 잠금으로 위임한다. */
export async function withIndexLock<T>(root: string, action: () => Promise<T>): Promise<T> {
    return new GraphWorkspaceStore(root).withLock(action);
}

/** 전체 파일 수를 미리 조사하지 않고 현재 단계와 처리 건수를 전달한다. */
type ReportProgress = (message: string) => void;

/** 갱신 시점에만 메시지를 만들고 확장 호스트가 대기 중인 이벤트를 처리하도록 한다. */
function progressReporter(report?: ReportProgress) {
    let next = 0;
    /** 순회와 저장 단계가 하나의 갱신 주기를 공유한다. */
    return (phase: string, indexed: number, reused: number, skipped: number) => {
        if (!report) return;
        const now = performance.now();
        if (now < next) return;
        next = now + 500;
        report(`${phase} · 색인 ${indexed}개 (재사용 ${reused}개) · 건너뜀 ${skipped}개`);
        return new Promise<void>(resolve => setImmediate(resolve));
    };
}

/** 잠금 내부에서 SourcePolicy와 디스크 스탬프를 사용해 프로젝트를 증분·전체 색인한다. */
async function buildProjectIndexLocked(root: string, extensionPath: string, progress = progressReporter()) {
    const policy = new SourcePolicy(root);
    const index = new GraphIndex(root, extensionPath, policy);
    // 기존 디스크 캐시를 읽어 변경되지 않은 파일의 디스크 읽기·WASM 재파싱을 생략한다.
    await progress('캐시 준비', 0, 0, 0);
    await index.initialize(true);
    const seenFiles = new Set<string>();
    const excludedByReason: Record<string, number> = {};
    const excludedSamples: Array<{ path: string; reason: string }> = [];
    let filesIndexed = 0;
    let filesParsed = 0;
    let filesReused = 0;
    let filesSkipped = 0;

    /** 심볼릭 링크를 따라 프로젝트 밖으로 나가지 않고 파일을 증분 색인한다. */
    async function visit(directory: string): Promise<void> {
        const entries = await fs.promises.readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
            const pause = progress('파일 처리', filesIndexed, filesReused, filesSkipped);
            if (pause) await pause;
            const file = path.join(directory, entry.name);
            const relPosix = path.relative(root, file).split(path.sep).join('/');
            const decision = policy.decide(file, entry.isDirectory());
            if (!decision.included) {
                excludedByReason[decision.reason] = (excludedByReason[decision.reason] || 0) + 1;
                if (excludedSamples.length < 20) excludedSamples.push({ path: relPosix, reason: decision.reason });
                filesSkipped++;
                continue;
            }
            if (entry.isDirectory()) {
                await visit(file);
            } else if (entry.isFile() && CodeParser.getLanguageFromFile(file)) {
                const stat = await fs.promises.stat(file);
                if (stat.size > MAX_FILE_SIZE_BYTES) {
                    filesSkipped++;
                    continue;
                }
                seenFiles.add(file);
                if (index.isFileUnchangedOnDisk(file, stat.mtimeMs, stat.size)) {
                    filesReused++;
                    filesIndexed++;
                    continue;
                }
                await index.updateFile(file, true, stat);
                filesParsed++;
                filesIndexed++;
                // 확장 호스트 응답성을 유지하면서 파일마다 이벤트 루프를 양보하는 오버헤드를 줄인다.
                if (filesParsed % 25 === 0) {
                    await new Promise(resolve => setImmediate(resolve));
                }
            }
        }
    }

    try {
        await visit(root);
        const filesRemoved = index.pruneRemovedFiles(seenFiles);
        await progress('관계 분석', filesIndexed, filesReused, filesSkipped);
        // 전체 심볼이 모인 뒤 해석해야 순회 순서가 외부 호출 대상을 결정하지 않는다.
        index.resolveRelations();
        const data = index.getGraphData();
        const parseErrorFiles = index.getParseErrorFiles();
        await progress('그래프 저장', filesIndexed, filesReused, filesSkipped);
        const exports = await writeGraphExport(root, data, parseErrorFiles.length);
        await index.saveCache();
        return {
            workspaceRoot: root,
            cachePath: new GraphWorkspaceStore(root).getCachePath(),
            filesIndexed,
            filesParsed,
            filesReused,
            filesRemoved,
            filesSkipped,
            excludedByReason,
            excludedSamples,
            parseErrorFiles,
            symbolsCount: Object.keys(data.symbols).length,
            relationsCount: Object.keys(data.relations).length,
            ...exports
        };
    } finally {
        index.dispose();
    }
}

/** 지원 파일만 순회하되 기존 디스크 캐시 스탬프가 일치하는 파일은 재사용해 증분 색인한다. */
export async function buildProjectIndex(root: string, extensionPath: string, report?: ReportProgress) {
    if (!path.isAbsolute(root)) throw new Error('프로젝트 절대 경로가 필요합니다.');
    root = fs.realpathSync(root);
    return withIndexLock(root, () => buildProjectIndexLocked(root, extensionPath, progressReporter(report)));
}

/** 변경된 파일 목록만 증분 갱신하고, 디렉터리·정책 변경·캐시 누락 등 범위를 확정할 수 없으면 전체 생성으로 복구한다. */
export async function updateProjectIndex(root: string, extensionPath: string, changedFiles: string[], report?: ReportProgress) {
    if (!path.isAbsolute(root)) throw new Error('프로젝트 절대 경로가 필요합니다.');
    root = fs.realpathSync(root);
    return withIndexLock(root, async () => {
        const progress = progressReporter(report);
        /** 전체 순회로 전환해도 직전 갱신 시간을 유지한다. */
        const rebuild = () => buildProjectIndexLocked(root, extensionPath, progress);
        if (!changedFiles.length) {
            return rebuild();
        }

        const policy = new SourcePolicy(root);
        const uniqueTargets = [...new Set(changedFiles.map(f => path.resolve(f)))];
        const fileOps: Array<{ file: string; kind: 'update' | 'remove'; stat?: fs.Stats }> = [];
        for (const [position, target] of uniqueTargets.entries()) {
            const pause = progress(`변경 확인 ${position}/${uniqueTargets.length}`, 0, 0, 0);
            if (pause) await pause;
            const rel = path.relative(root, target);
            if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
            if (policy.isPolicyFile(target)) {
                return rebuild();
            }
            try {
                const stat = fs.lstatSync(target);
                if (stat.isDirectory() || stat.isSymbolicLink()) {
                    return rebuild();
                }
                if (!policy.decide(target, false).included) {
                    fileOps.push({ file: target, kind: 'remove' });
                    continue;
                }
                if (!CodeParser.getLanguageFromFile(target)) continue;
                if (stat.size > MAX_FILE_SIZE_BYTES) {
                    fileOps.push({ file: target, kind: 'remove' });
                } else {
                    fileOps.push({ file: target, kind: 'update', stat });
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                    if (!CodeParser.getLanguageFromFile(target)) {
                        return rebuild();
                    }
                    fileOps.push({ file: target, kind: 'remove' });
                } else {
                    return rebuild();
                }
            }
        }

        if (fileOps.length === 0) {
            return rebuild();
        }

        const existingCache = await new GraphWorkspaceStore(root).load();
        if (!existingCache || !existingCache.extractedRelations) {
            return rebuild();
        }

        const index = new GraphIndex(root, extensionPath, policy);
        try {
            await index.initialize(true);
            if (!index.hasLoadedCache()) {
                return rebuild();
            }
            let filesParsed = 0;
            let filesRemoved = 0;
            let filesSkipped = 0;
            for (const op of fileOps) {
                const pause = progress('변경 반영', filesParsed, 0, filesSkipped);
                if (pause) await pause;
                if (op.kind === 'update') {
                    await index.updateFile(op.file, true, op.stat);
                    filesParsed++;
                } else {
                    await index.removeFile(op.file, true);
                    filesRemoved++;
                    filesSkipped++;
                }
            }
            await progress('관계 분석', filesParsed, 0, filesSkipped);
            index.resolveRelations();
            const data = index.getGraphData();
            const parseErrorFiles = index.getParseErrorFiles();
            await progress('그래프 저장', filesParsed, 0, filesSkipped);
            const exports = await writeGraphExport(root, data, parseErrorFiles.length);
            await index.saveCache();
            const filesIndexed = (data.files || []).length;
            return {
                workspaceRoot: root,
                cachePath: new GraphWorkspaceStore(root).getCachePath(),
                filesIndexed,
                filesParsed,
                filesReused: Math.max(0, filesIndexed - filesParsed),
                filesRemoved,
                filesSkipped,
                excludedByReason: {} as Record<string, number>,
                excludedSamples: [] as Array<{ path: string; reason: string }>,
                parseErrorFiles,
                symbolsCount: Object.keys(data.symbols).length,
                relationsCount: Object.keys(data.relations).length,
                ...exports
            };
        } finally {
            index.dispose();
        }
    });
}

/** Graphify Watch와 동일하게 소스 파일 변경을 디바운스 감시하고 코드 그래프를 자동 갱신한다. */
export class ProjectWatcher {
    private fsWatcher: fs.FSWatcher | null = null;
    private timer: NodeJS.Timeout | null = null;
    private changedFiles = new Set<string>();
    private active = false;
    private watchMode: WatchMode = 'off';
    private building = false;
    private pendingRebuild = false;
    private currentRun: Promise<void> | null = null;
    private readonly debounceMs: number;
    private readonly realRoot: string;
    private sourcePolicy: SourcePolicy | null = null;

    /** 감시할 프로젝트 루트와 확장 자산 경로, 디바운스 옵션을 설정한다. */
    constructor(root: string, private readonly extensionPath: string, private readonly options: WatchOptions = {}) {
        this.realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
        this.debounceMs = options.debounceMs ?? 2500;
    }

    /** 무시·설정 파일이 바뀌면 공통 정책을 갱신해 빌드와 같은 범위를 사용한다. */
    private getSourcePolicy(): SourcePolicy {
        if (!this.sourcePolicy || !this.sourcePolicy.isCurrent()) this.sourcePolicy = new SourcePolicy(this.realRoot);
        return this.sourcePolicy;
    }

    /** 색인 제외 경로를 걸러내고 소스·폴더·삭제된 경로의 변경을 판별한다. */
    public shouldTrackFile(filePath: string): boolean {
        const resolved = path.resolve(filePath);
        const rel = path.relative(this.realRoot, resolved);
        if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
        const policy = this.getSourcePolicy();
        // 하위 무시 파일의 생성·삭제도 재색인으로 전달한다.
        if (policy.isPolicyFile(resolved)) {
            if (path.dirname(resolved) !== this.realRoot && !policy.decide(path.dirname(resolved), true).included) return false;
            this.sourcePolicy = null;
            return true;
        }
        let isDir = false;
        let exists = true;
        try {
            isDir = fs.lstatSync(resolved).isDirectory();
        } catch (error) {
            exists = false;
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        }
        // 삭제된 최상위 폴더는 파일로 판정하면 루트 직속 파일 선택에 가려질 수 있다.
        if (!policy.decide(resolved, isDir).included &&
            (exists || path.dirname(resolved) !== this.realRoot || !policy.decide(resolved, true).included)) return false;
        if (CodeParser.getLanguageFromFile(resolved)) return true;
        // 삭제·이름 변경 뒤에는 확장자로 폴더를 구별할 수 없으므로 재색인한다.
        return isDir || !exists;
    }

    /** 파일 시스템 감시를 시작한다. 외부 이벤트 전용 폴백이 허용되지 않으면 시작 실패를 호출자에 전달한다. */
    public start(): WatchMode {
        if (this.active) return this.watchMode;
        try {
            this.fsWatcher = fs.watch(this.realRoot, { recursive: true }, (_event, filename) => {
                if (!filename) return;
                this.notifyFileChanged(path.join(this.realRoot, filename.toString()));
            });
            this.active = true;
            this.watchMode = 'fs';
            this.fsWatcher.on('error', err => {
                if (this.fsWatcher) {
                    try { this.fsWatcher.close(); } catch { /* 이미 닫힌 감시기 무시 */ }
                    this.fsWatcher = null;
                }
                if (this.options.allowExternalOnly) {
                    this.watchMode = 'external-only';
                } else {
                    this.active = false;
                    this.watchMode = 'error';
                    this.cancelPending();
                }
                if (this.options.onWatchError) {
                    this.options.onWatchError(err);
                } else {
                    this.options.onRebuildError?.(err);
                }
            });
            return this.watchMode;
        } catch (err) {
            this.fsWatcher = null;
            if (this.options.allowExternalOnly) {
                this.active = true;
                this.watchMode = 'external-only';
                this.options.onWatchError?.(err);
                return this.watchMode;
            }
            this.active = false;
            this.watchMode = 'error';
            throw err;
        }
    }

    /** 단일 파일 변경 이벤트를 등록하고 디바운스 타이머를 재설정한다. */
    public notifyFileChanged(filePath: string): void {
        if (!this.active || !this.shouldTrackFile(filePath)) return;
        this.changedFiles.add(path.resolve(filePath));
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = null;
            this.currentRun = this.runRebuildLoop();
        }, this.debounceMs);
    }

    /** 감시 시작 시 선택 범위에 맞게 기존 캐시를 갱신한다. */
    public refreshScope(): void {
        this.notifyFileChanged(path.join(this.realRoot, SCOPE_NAME));
    }

    /** 진행 중인 생성과 대기 중인 변경 사항을 순차 처리한다. */
    private async runRebuildLoop(): Promise<void> {
        if (this.building) {
            this.pendingRebuild = true;
            return;
        }
        this.building = true;
        try {
            do {
                this.pendingRebuild = false;
                const batch = [...this.changedFiles];
                this.changedFiles.clear();
                if (!this.active) break;
                this.options.onRebuildStart?.(batch);
                try {
                    const result = await updateProjectIndex(this.realRoot, this.extensionPath, batch, this.options.onProgress);
                    this.options.onRebuildDone?.(result);
                } catch (error) {
                    // 수동 빌드나 외부 MCP가 잠금을 보유 중이면 오류 대신 다음 디바운스 주기로 재예약한다.
                    if (this.active && error instanceof Error && error.message.includes('이미 그래프를 생성 중입니다')) {
                        for (const file of batch) this.changedFiles.add(file);
                        if (!this.timer) {
                            this.timer = setTimeout(() => {
                                this.timer = null;
                                this.currentRun = this.runRebuildLoop();
                            }, this.debounceMs);
                        }
                        this.options.onRebuildError?.(error);
                        break;
                    }
                    this.options.onRebuildError?.(error);
                }
            } while (this.pendingRebuild && this.active);
        } finally {
            this.building = false;
            this.currentRun = null;
        }
    }

    /** 수동 빌드나 캐시 초기화 전에 예약된 디바운스 갱신을 취소한다. */
    public cancelPending(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.changedFiles.clear();
        this.pendingRebuild = false;
    }

    /** 예약된 디바운스 타이머와 실행 중인 그래프 갱신이 모두 끝날 때까지 대기한다. */
    public async waitForIdle(): Promise<void> {
        while (this.timer || this.building || this.currentRun) {
            if (this.currentRun) {
                await this.currentRun;
            } else {
                await new Promise(resolve => setTimeout(resolve, 25));
            }
        }
    }

    /** 현재 감시 활성화 여부를 반환한다. */
    public isWatching(): boolean {
        return this.active && (this.fsWatcher !== null || (Boolean(this.options.allowExternalOnly) && this.watchMode === 'external-only'));
    }

    /** 현재 감시 모드(fs, external-only, error, off)를 반환한다. */
    public getMode(): WatchMode {
        return this.watchMode;
    }

    /** 감시 중인 프로젝트 루트 경로를 반환한다. */
    public getRoot(): string {
        return this.realRoot;
    }

    /** 타이머와 파일 감시 자원을 정리하고 감시를 중지한다. */
    public stop(): void {
        this.active = false;
        this.watchMode = 'off';
        this.cancelPending();
        if (this.fsWatcher) {
            this.fsWatcher.close();
            this.fsWatcher = null;
        }
    }
}
