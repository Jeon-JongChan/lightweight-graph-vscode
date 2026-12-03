import * as fs from 'fs';
import * as path from 'path';
import { GraphIndex } from '../storage/index';
import { GraphWorkspaceStore } from '../storage/cache';
import { DEFAULT_EXCLUDED_FOLDERS, MAX_FILE_SIZE_BYTES } from '../common/config';
import { CodeParser } from './parser';
import { writeGraphExport } from '../storage/export';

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

/** 실시간 감시(Watch) 동작 옵션이다. */
export interface WatchOptions {
    debounceMs?: number;
    onRebuildStart?: (changedFiles: string[]) => void;
    onRebuildDone?: (result: Awaited<ReturnType<typeof buildProjectIndex>>) => void;
    onRebuildError?: (error: unknown) => void;
}

/** 확장과 MCP가 같은 프로젝트의 캐시를 동시에 쓰지 못하게 GraphWorkspaceStore 배타 잠금으로 위임한다. */
export async function withIndexLock<T>(root: string, action: () => Promise<T>): Promise<T> {
    return new GraphWorkspaceStore(root).withLock(action);
}

/** 지원 파일만 순회하되 기존 디스크 캐시 스탬프가 일치하는 파일은 재사용해 증분 색인한다. */
export async function buildProjectIndex(root: string, extensionPath: string) {
    if (!path.isAbsolute(root)) throw new Error('프로젝트 절대 경로가 필요합니다.');
    root = fs.realpathSync(root);
    return withIndexLock(root, async () => {
        const index = new GraphIndex(root, extensionPath);
        // 기존 디스크 캐시를 읽어 변경되지 않은 파일의 디스크 읽기·WASM 재파싱을 생략한다.
        await index.initialize(true);
        const ignoreMatcher = loadIgnoreMatcher(root);
        const seenFiles = new Set<string>();
        let filesIndexed = 0;
        let filesParsed = 0;
        let filesReused = 0;
        let filesSkipped = 0;

        /** 심볼릭 링크를 따라 프로젝트 밖으로 나가지 않고 파일을 증분 색인한다. */
        async function visit(directory: string): Promise<void> {
            const entries = await fs.promises.readdir(directory, { withFileTypes: true });
            for (const entry of entries) {
                const file = path.join(directory, entry.name);
                const relPosix = path.relative(root, file).split(path.sep).join('/');
                if (entry.isDirectory()) {
                    if (DEFAULT_EXCLUDED_FOLDERS.includes(entry.name)) continue;
                    // 부정 규칙(`!`)이 없는 경우 무시된 디렉터리 하위를 순회하지 않아 탐색 비용을 줄인다.
                    if (!ignoreMatcher.hasNegations && ignoreMatcher.ignores(relPosix, true)) continue;
                    await visit(file);
                } else if (entry.isFile() && CodeParser.getLanguageFromFile(file)) {
                    if (ignoreMatcher.ignores(relPosix, false)) {
                        filesSkipped++;
                        continue;
                    }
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
            // 전체 심볼이 모인 뒤 해석해야 순회 순서가 외부 호출 대상을 결정하지 않는다.
            index.resolveRelations();
            const data = index.getGraphData();
            const parseErrorFiles = index.getParseErrorFiles();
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
    private building = false;
    private pendingRebuild = false;
    private currentRun: Promise<void> | null = null;
    private readonly debounceMs: number;
    private readonly realRoot: string;
    private cachedIgnore: { mtimeMs: number; matcher: IgnoreMatcher } | null = null;

    /** 감시할 프로젝트 루트와 확장 자산 경로, 디바운스 옵션을 설정한다. */
    constructor(root: string, private readonly extensionPath: string, private readonly options: WatchOptions = {}) {
        this.realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
        this.debounceMs = options.debounceMs ?? 2500;
    }

    /** `.graphifyignore`의 변경 시점을 확인해 최신 매처를 반환한다. */
    private getIgnoreMatcher(): IgnoreMatcher {
        const ignorePath = path.join(this.realRoot, '.graphifyignore');
        let mtimeMs = -1;
        try {
            if (fs.existsSync(ignorePath)) mtimeMs = fs.statSync(ignorePath).mtimeMs;
        } catch {
            mtimeMs = -1;
        }
        if (!this.cachedIgnore || this.cachedIgnore.mtimeMs !== mtimeMs) {
            this.cachedIgnore = { mtimeMs, matcher: loadIgnoreMatcher(this.realRoot) };
        }
        return this.cachedIgnore.matcher;
    }

    /** 색인 제외 경로를 걸러내고 소스·폴더·삭제된 경로의 변경을 판별한다. */
    public shouldTrackFile(filePath: string): boolean {
        const resolved = path.resolve(filePath);
        const rel = path.relative(this.realRoot, resolved);
        if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
        const relPosix = rel.split(path.sep).join('/');
        // `.graphifyignore` 자체가 수정되면 제외 규칙을 반영하기 위해 재색인한다.
        if (relPosix === '.graphifyignore') return true;
        const parts = rel.split(path.sep);
        if (parts.some(part => DEFAULT_EXCLUDED_FOLDERS.includes(part))) {
            return false;
        }
        let isDir = false;
        let exists = true;
        try {
            isDir = fs.lstatSync(resolved).isDirectory();
        } catch (error) {
            exists = false;
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        }
        const matcher = this.getIgnoreMatcher();
        if (matcher.ignores(relPosix, isDir)) return false;
        if (CodeParser.getLanguageFromFile(resolved)) return true;
        // 삭제·이름 변경 뒤에는 확장자로 폴더를 구별할 수 없으므로 재색인한다.
        return isDir || !exists;
    }

    /** 파일 시스템 감시를 시작한다. */
    public start(): void {
        if (this.active) return;
        this.active = true;
        try {
            this.fsWatcher = fs.watch(this.realRoot, { recursive: true }, (_event, filename) => {
                if (!filename) return;
                this.notifyFileChanged(path.join(this.realRoot, filename.toString()));
            });
            this.fsWatcher.on('error', err => this.options.onRebuildError?.(err));
        } catch {
            // fs.watch recursive 미지원 환경에서는 외부 이벤트(notifyFileChanged)로 동작한다.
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
                    const result = await buildProjectIndex(this.realRoot, this.extensionPath);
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
        return this.active;
    }

    /** 감시 중인 프로젝트 루트 경로를 반환한다. */
    public getRoot(): string {
        return this.realRoot;
    }

    /** 타이머와 파일 감시 자원을 정리하고 감시를 중지한다. */
    public stop(): void {
        this.active = false;
        this.cancelPending();
        if (this.fsWatcher) {
            this.fsWatcher.close();
            this.fsWatcher = null;
        }
    }
}
