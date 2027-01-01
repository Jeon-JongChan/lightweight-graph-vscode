import * as fs from 'fs';
import { GraphData, Relation, SymbolInfo } from '../common/types';
import { CodeParser } from '../core/parser';
import { analyzeFile } from '../core/analyzers';
import { GraphCache } from './cache';
import { ImportResolver } from '../core/imports';
import { RelationResolver } from '../core/resolution';
import * as path from 'path';
import { EXTRACTION_VERSION, filterGraphSources, SourcePolicy } from '../core/source-policy';

const MAX_AST_CACHE_ENTRIES = 5000;
export const MAX_AST_CACHE_BYTES = 64 * 1024 * 1024; // 64MiB 원문 보관 상한

interface AstCacheEntry {
    root: string;
    content: string;
    bytes: number;
    hasError: boolean;
    symbols: SymbolInfo[];
    relations: Relation[];
}

/** 파일 내용이 변경되지 않았을 때 Tree-sitter WASM 재파싱을 건너뛰기 위한 프로세스 내 AST 캐시이다. */
const rawAstCache = new Map<string, AstCacheEntry>();
let rawAstCacheBytes = 0;

/** 전역 AST 캐시에 항목을 LRU 순서와 바이트 상한 내에서 저장한다. */
function putRawAstCache(filePath: string, entry: AstCacheEntry): void {
    const prev = rawAstCache.get(filePath);
    if (prev) {
        rawAstCacheBytes -= prev.bytes;
        rawAstCache.delete(filePath);
    }
    if (entry.bytes > MAX_AST_CACHE_BYTES) {
        return;
    }
    while (rawAstCache.size >= MAX_AST_CACHE_ENTRIES || rawAstCacheBytes + entry.bytes > MAX_AST_CACHE_BYTES) {
        const oldestKey = rawAstCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = rawAstCache.get(oldestKey);
        if (oldest) rawAstCacheBytes -= oldest.bytes;
        rawAstCache.delete(oldestKey);
    }
    rawAstCache.set(filePath, entry);
    rawAstCacheBytes += entry.bytes;
}

/** 닫힌 프로젝트에 속한 AST 캐시 항목만 제거하고 다른 활성 프로젝트 항목은 유지한다. */
export function evictProjectAstCache(workspaceRoot: string): void {
    const normalizedRoot = fs.existsSync(workspaceRoot) ? fs.realpathSync(workspaceRoot) : path.resolve(workspaceRoot);
    const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;
    for (const [key, entry] of rawAstCache.entries()) {
        if (entry.root === normalizedRoot || key === normalizedRoot || key.startsWith(prefix)) {
            rawAstCacheBytes -= entry.bytes;
            rawAstCache.delete(key);
        }
    }
    if (rawAstCacheBytes < 0) rawAstCacheBytes = 0;
}

/** 현재 프로세스 내 AST 캐시의 항목 수와 원문 바이트 사용량을 반환한다. */
export function getAstCacheStats(): { entries: number; bytes: number; maxBytes: number } {
    return { entries: rawAstCache.size, bytes: rawAstCacheBytes, maxBytes: MAX_AST_CACHE_BYTES };
}

/** AST에서 추출한 프로젝트 심볼과 관계를 관리한다. */
export class GraphIndex {
    private data: GraphData;
    private cache: GraphCache;
    private parser = new CodeParser();
    private extensionPath?: string;
    private parseErrorFiles = new Set<string>();
    private workspaceRoot: string;
    private indexedContents = new Map<string, string>();
    private trackedFiles = new Set<string>();
    private loadedFromCache = false;
    private normalizedRoot: string;

    /** 프로젝트 캐시와 파서의 자산 경로를 설정한다. */
    constructor(workspaceRoot: string, extensionPath?: string, private readonly sourcePolicy = new SourcePolicy(workspaceRoot)) {
        this.workspaceRoot = workspaceRoot;
        this.normalizedRoot = fs.existsSync(workspaceRoot) ? fs.realpathSync(workspaceRoot) : path.resolve(workspaceRoot);
        this.cache = new GraphCache(workspaceRoot);
        this.data = { version: '1.0', files: [], fileStamps: {}, parseErrorFiles: [], symbols: {}, relations: {}, extractedRelations: {} };
        this.extensionPath = extensionPath;
    }

    /** 파서를 준비하고 필요할 때 기존 스냅샷을 읽는다. */
    public async initialize(loadCache = true): Promise<void> {
        await this.parser.initialize(this.extensionPath, []);
        const cached = loadCache ? await this.cache.load() : null;
        // 추출 규칙 변경은 파일 시각이 같아도 오래된 원시 사실의 재사용을 막는다.
        const loaded = cached?.extractionVersion === EXTRACTION_VERSION ? filterGraphSources(cached, this.sourcePolicy) : null;
        this.loadedFromCache = loaded !== null;
        if (loaded) {
            this.data = loaded;
            this.data.files ||= [...new Set([...Object.values(loaded.symbols).map(symbol => symbol.filePath),
                ...Object.values(loaded.relations).map(relation => relation.sourceId.split('::')[0])])];
            this.data.fileStamps ||= {};
            this.parseErrorFiles = new Set(loaded.parseErrorFiles || []);
            this.trackedFiles = new Set(this.data.files);
            if (!loaded.extractedRelations) {
                // 이전 캐시의 해석 결과를 원시 사실로 오인하지 않고 프로젝트 내부 소스에서 복원한다.
                const files = new Set([...Object.values(loaded.symbols).map(symbol => symbol.filePath),
                    ...Object.values(loaded.relations).map(relation => relation.sourceId.split('::')[0])]);
                this.data = { version: '1.0', files: [], fileStamps: {}, parseErrorFiles: [], symbols: {}, relations: {}, extractedRelations: {} };
                this.trackedFiles.clear();
                this.parseErrorFiles.clear();
                const realRoot = fs.realpathSync(this.workspaceRoot);
                for (const file of files) {
                    const relative = path.relative(realRoot, path.resolve(file));
                    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !fs.existsSync(file)) continue;
                    if (!this.sourcePolicy.decide(file).included) continue;
                    const realRelative = path.relative(realRoot, fs.realpathSync(file));
                    if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) continue;
                    await this.updateFile(file, true);
                }
                this.resolveRelations();
            }
        }
    }

    /** 디스크의 파일 수정 시각과 크기가 기존 스냅샷과 일치하면 재파싱을 생략할 수 있는지 판별한다. */
    public isFileUnchangedOnDisk(filePath: string, mtimeMs: number, size: number): boolean {
        const stamp = this.data.fileStamps?.[filePath];
        return Boolean(stamp && this.trackedFiles.has(filePath) && stamp.mtimeMs === mtimeMs && stamp.size === size);
    }

    /** 파일을 파싱한 뒤 기존 항목을 교체하며 실패는 호출자에게 전달한다. */
    public async updateFile(filePath: string, skipSave: boolean = false, precomputedStat?: { mtimeMs: number; size: number }): Promise<void> {
        if (!this.sourcePolicy.decide(filePath).included) return;
        const language = CodeParser.getLanguageFromFile(filePath);
        if (!language) return;

        try {
            const stat = precomputedStat ?? await fs.promises.stat(filePath);
            // DMI는 PNG의 텍스트 메타데이터만 읽으며 바이너리 바이트를 손실 없이 전달한다.
            const content = await fs.promises.readFile(filePath, language === 'dmi' ? 'latin1' : 'utf-8');
            // 현재 인스턴스에서 확인한 파일만 생략한다. 디스크 캐시의 신선도는 스탬프로 별도 판별한다.
            if (this.indexedContents.get(filePath) === content) {
                this.data.fileStamps ||= {};
                this.data.fileStamps[filePath] = { mtimeMs: stat.mtimeMs, size: stat.size };
                if (!skipSave) {
                    this.resolveRelations();
                    await this.saveCache();
                }
                return;
            }
            const astKey = `${EXTRACTION_VERSION}\0${filePath}`;
            let entry = rawAstCache.get(astKey);
            if (entry && entry.content === content) {
                // LRU 순서 유지를 위해 히트한 항목을 최신 위치로 갱신한다.
                rawAstCache.delete(astKey);
                rawAstCache.set(astKey, entry);
            } else {
                await this.parser.initialize(this.extensionPath, [language]);
                const { symbols, relations, hasError } = analyzeFile(language, content, filePath, this.parser);
                entry = {
                    root: this.normalizedRoot,
                    content,
                    bytes: Buffer.byteLength(content, 'utf8'),
                    hasError,
                    symbols: symbols.map(s => ({ ...s })),
                    relations: relations.map(r => ({ ...r }))
                };
                putRawAstCache(astKey, entry);
            }

            this.removeFileEntries(filePath);
            this.data.files!.push(filePath);
            this.data.fileStamps ||= {};
            this.data.fileStamps[filePath] = { mtimeMs: stat.mtimeMs, size: stat.size };
            this.trackedFiles.add(filePath);
            if (entry.hasError) this.parseErrorFiles.add(filePath);

            // 키가 같은 중복 선언은 하나로 합친다.
            for (const sym of entry.symbols) {
                this.data.symbols[sym.id] = { ...sym };
            }
            for (const rel of entry.relations) {
                this.data.relations[rel.id] = { ...rel };
                this.data.extractedRelations![rel.id] = { ...rel };
            }
            this.indexedContents.set(filePath, content);

            if (!skipSave) {
                this.resolveRelations();
                await this.saveCache();
            }
        } catch (error) {
            throw new Error(`파일 색인 실패: ${filePath}`, { cause: error });
        }
    }

    /** 삭제되었거나 무시 규칙에 새로 포함된 파일들의 항목을 단일 패스로 일괄 제거한다. */
    public pruneRemovedFiles(presentFiles: Set<string>): number {
        const removed = new Set<string>();
        for (const file of this.trackedFiles) {
            if (!presentFiles.has(file)) removed.add(file);
        }
        if (removed.size === 0) return 0;

        for (const file of removed) {
            this.trackedFiles.delete(file);
            this.indexedContents.delete(file);
            this.parseErrorFiles.delete(file);
            if (this.data.fileStamps) delete this.data.fileStamps[file];
        }
        this.data.files = (this.data.files || []).filter(file => !removed.has(file));
        for (const id in this.data.symbols) {
            if (removed.has(this.data.symbols[id].filePath)) {
                delete this.data.symbols[id];
            }
        }
        for (const id in this.data.relations) {
            const srcFile = this.data.relations[id].sourceId.split('::')[0];
            if (removed.has(srcFile)) {
                delete this.data.relations[id];
            }
        }
        if (this.data.extractedRelations) {
            for (const id in this.data.extractedRelations) {
                const srcFile = this.data.extractedRelations[id].sourceId.split('::')[0];
                if (removed.has(srcFile)) {
                    delete this.data.extractedRelations[id];
                }
            }
        }
        return removed.size;
    }

    /** 완성된 스냅샷과 구문 경고 파일 목록을 저장한다. */
    public async saveCache(): Promise<void> {
        this.data.parseErrorFiles = [...this.parseErrorFiles];
        this.data.extractionVersion = EXTRACTION_VERSION;
        this.data.sourcePolicyFingerprint = this.sourcePolicy.fingerprint();
        this.data.sourcePolicyInputs = this.sourcePolicy.inputPaths();
        this.data.includeExternal = this.sourcePolicy.includeExternal;
        await this.cache.save(this.data);
    }

    /** 기존 캐시 스냅샷이 정상 로드되었는지 반환한다. */
    public hasLoadedCache(): boolean {
        return this.loadedFromCache;
    }

    /** 파일의 심볼과 관계를 제거한다. skipSave가 true이면 해석·저장을 호출자에게 위임한다. */
    public async removeFile(filePath: string, skipSave = false): Promise<void> {
        this.removeFileEntries(filePath);
        if (!skipSave) {
            this.resolveRelations();
            await this.cache.save(this.data);
        }
    }

    /** 메모리에서 특정 파일에 속한 항목을 제거한다. */
    private removeFileEntries(filePath: string) {
        this.indexedContents.delete(filePath);
        // 새 스냅샷에 처음 추가되는 파일은 기존 전체 그래프를 순회할 필요가 없다.
        if (!this.trackedFiles.has(filePath)) return;
        this.trackedFiles.delete(filePath);
        if (this.data.fileStamps) delete this.data.fileStamps[filePath];
        this.data.files = this.data.files?.filter(file => file !== filePath) || [];
        this.parseErrorFiles.delete(filePath);
        for (const id in this.data.symbols) {
            if (this.data.symbols[id].filePath === filePath) {
                delete this.data.symbols[id];
            }
        }
        for (const id in this.data.relations) {
            const rel = this.data.relations[id];
            // 대상 파일을 갱신할 때 다른 파일이 선언한 임포트·호출까지 지우면 안 된다.
            if (rel.sourceId === filePath || rel.sourceId.startsWith(`${filePath}::`) || rel.id.startsWith(`${filePath}::`)) {
                delete this.data.relations[id];
            }
        }
        for (const [id, relation] of Object.entries(this.data.extractedRelations || {})) {
            if (relation.sourceId === filePath || relation.sourceId.startsWith(`${filePath}::`)) {
                delete this.data.extractedRelations![id];
            }
        }
    }

    /** 원시 사실에서 다시 시작하여 임포트 어댑터로 파일 대상을 연결한다. */
    public resolveImports(): void {
        if (this.data.extractedRelations) {
            this.data.relations = Object.fromEntries(Object.entries(this.data.extractedRelations).map(([id, relation]) => [id, { ...relation }]));
        }
        new ImportResolver(this.data, this.workspaceRoot).resolve();
    }

    /** 공유 전략 체인으로 현재 심볼의 관계를 해석한다. */
    public resolveRelations(): void {
        this.resolveImports();
        new RelationResolver(this.data).resolve();
    }

    /** 현재 메모리의 그래프를 반환한다. */
    public getGraphData(): GraphData {
        this.data.includeExternal = this.sourcePolicy.includeExternal;
        return this.data;
    }

    /** 문법 오류 또는 미지원 방언 구문이 있었던 파일을 반환한다. */
    public getParseErrorFiles(): string[] {
        return [...this.parseErrorFiles];
    }

    /** 캐시를 빈 그래프로 초기화한다. */
    public async clear(): Promise<void> {
        this.data = { version: '1.0', files: [], fileStamps: {}, parseErrorFiles: [], symbols: {}, relations: {}, extractedRelations: {} };
        this.parseErrorFiles.clear();
        this.indexedContents.clear();
        this.trackedFiles.clear();
        await this.cache.clear();
    }

    /** 반복 생성 시 파서의 WASM 메모리를 해제한다. */
    public dispose(): void {
        this.parser.dispose();
    }
}
