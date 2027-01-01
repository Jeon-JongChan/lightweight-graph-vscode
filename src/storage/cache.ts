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

/** 프로젝트 그래프를 공통 경로에 저장하고 이전 캐시를 읽는다. */
export class GraphCache {
    private cachePath: string;
    private legacyPath: string;

    /** 새 저장 경로와 읽기 전용 호환 경로를 정한다. */
    constructor(workspaceRoot: string) {
        this.cachePath = path.join(workspaceRoot, '.tools', '.graphify', 'graph-cache.json');
        this.legacyPath = path.join(workspaceRoot, '.mcp', 'graph-cache.json');
    }

    /** 생성·삭제 대상인 새 캐시 경로를 반환한다. */
    public getCachePath(): string {
        return this.cachePath;
    }

    /** 기존 캐시를 보존하면서 완성된 JSON으로 교체한다. */
    public async save(data: GraphData): Promise<void> {
        fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
        await publishSnapshot(this.cachePath, JSON.stringify(data));
    }

    /** 새 캐시가 없을 때만 이전 경로를 읽고 잘못된 구조나 초기화 스냅샷을 거부한다. */
    public async load(): Promise<GraphData | null> {
        try {
            let content: string;
            try {
                content = await fs.promises.readFile(this.cachePath, 'utf-8');
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                content = await fs.promises.readFile(this.legacyPath, 'utf-8');
            }
            const data = JSON.parse(content) as GraphData;
            if (data && data.version === '1.0' && data.cleared === true) {
                return null;
            }
            if (data && data.version === '1.0' && data.symbols && data.relations &&
                (data.files === undefined || Array.isArray(data.files) && data.files.every(file => typeof file === 'string')) &&
                isSymbolRecord(data.symbols) &&
                isRelationRecord(data.relations) &&
                (data.extractedRelations === undefined || isRelationRecord(data.extractedRelations))) {
                return data;
            } else {
                console.error('Graph MCP: 캐시 형식이 올바르지 않습니다. 다시 생성하세요.');
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Graph MCP: 캐시를 읽지 못했습니다.', error);
        }
        return null;
    }

    /** 이전 캐시로 되돌아가지 않도록 명시적 초기화 스냅샷을 기록한다. */
    public async clear(): Promise<void> {
        await this.save({ version: '1.0', cleared: true, symbols: {}, relations: {} });
    }
}
