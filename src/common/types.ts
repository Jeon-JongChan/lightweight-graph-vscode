import languages from './languages.json';

export type Language = keyof typeof languages;

export interface Position {
    line: number;
    character: number;
}

export interface Range {
    start: Position;
    end: Position;
}

export type SymbolKind = 'class' | 'function' | 'method' | 'module' | 'interface' | 'variable';
export type RelationKind = 'import' | 'call' | 'inherit' | 'implement' | 'reference';
export type RelationCertainty = 'EXTRACTED' | 'RESOLVED' | 'INFERRED' | 'UNRESOLVED';

export interface SymbolInfo {
    id: string; // Unique ID (e.g. filepath::symbolname)
    name: string;
    kind: SymbolKind;
    filePath: string;
    range: Range;
    language: Language;
    documentation?: string;
    exportNames?: string[]; // 선언 이름과 다른 기본 내보내기 이름을 보존한다.
}

export interface Relation {
    id: string;
    sourceId: string;
    targetId: string;
    kind: RelationKind;
    certainty: RelationCertainty;
    confidenceScore?: number; // 관계 해석 신뢰도 점수 (0.0 ~ 1.0)
    receiver?: string; // 멤버 호출 시 수신 객체 식별자 힌트 (예: parser, cache, this)
    bindings?: Record<string, string>; // 임포트의 로컬 이름에서 원래 이름으로 연결한다. *는 모듈 수신자다.
    reexports?: Record<string, string>; // 내보낸 이름에서 원래 이름으로 연결한다. *는 전체 재수출이다.
    bindingScope?: string; // 함수 내부 Python 임포트가 다른 범위로 새지 않게 한다.
    lexicalBinding?: string; // 매개변수·지역 변수가 같은 이름을 가리는 가장 가까운 범위다.
    range?: Range; // Where the relationship is declared in the source code
}

/** 증분 색인 시 디스크 파일 변경 여부를 판별하는 최소 스탬프이다. */
export interface FileStamp {
    mtimeMs: number;
    size: number;
}

export interface GraphData {
    version: string;
    extractionVersion?: string; // 추출기 변경 시 파일 시각과 무관하게 AST를 갱신한다.
    sourcePolicyFingerprint?: string; // 소스 범위 정책의 버전과 규칙을 식별한다.
    sourcePolicyInputs?: string[]; // 재검증 시 전체 빌드에서 읽은 무시 파일 집합을 복원한다.
    includeExternal?: boolean; // 내보내기와 MCP가 공유하는 외부 모듈 표시 설정이다.
    files?: string[]; // 선언 없는 프로젝트·설정 파일도 실제 색인된 파일로 보존한다.
    fileStamps?: Record<string, FileStamp>; // 파일별 mtimeMs·size 스탬프로 변경되지 않은 파일의 재파싱을 생략한다.
    parseErrorFiles?: string[]; // 증분 재사용 시에도 구문 경고 파일 목록을 정확히 보존한다.
    symbols: Record<string, SymbolInfo>;
    relations: Record<string, Relation>;
    extractedRelations?: Record<string, Relation>; // 증분 갱신 시 다시 해석할 원시 AST 사실이다.
}

export interface McpQueryOptions {
    maxDepth?: number;
    maxNodes?: number;
    maxResultChars?: number;
}
