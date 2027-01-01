import * as path from 'path';
import { SymbolInfo } from '../common/types';

/** 테스트 경로 판별 결과를 정규화 경로별로 메모이제이션해 반복 정규식 검사를 줄인다. */
const testPathCache = new Map<string, boolean>();
const TEST_DIR_NAMES = new Set(['test', 'tests', 'spec', 'specs', '__tests__', '.test']);
const TEST_FILE_PATTERN = /^(test_.*|.*_test\..+|.*\.test\..+|.*\.spec\..+|.*_spec\..+|.*Tests?\.java|.*Tests\.cs)$/i;

/** 경로가 테스트 디렉터리 또는 테스트 파일 명명 규칙에 해당하는지 판별한다. */
function isTestPath(norm: string): boolean {
    if (!norm) return false;
    const cached = testPathCache.get(norm);
    if (cached !== undefined) return cached;
    const parts = norm.split('/');
    let result = false;
    for (let i = 0; i < parts.length; i++) {
        if (TEST_DIR_NAMES.has(parts[i].toLowerCase())) {
            result = true;
            break;
        }
    }
    if (!result) {
        const base = parts[parts.length - 1] || '';
        result = TEST_FILE_PATTERN.test(base);
    }
    if (testPathCache.size >= 20000) testPathCache.clear();
    testPathCache.set(norm, result);
    return result;
}

/** 다중 동명 심볼 후보를 비테스트 우선 규칙과 경로 근접도(같은 파일 -> 같은 폴더 -> 최장 공통 접두사)로 단일화한다. */
export function disambiguateCandidates(candidates: SymbolInfo[], callSiteFile: string): SymbolInfo | null {
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const sourceFile = callSiteFile.replace(/\\/g, '/');
    const files = new Map<string, string>();
    const testCands: SymbolInfo[] = [];
    const nonTestCands: SymbolInfo[] = [];

    for (const candidate of candidates) {
        const norm = candidate.filePath.replace(/\\/g, '/');
        files.set(candidate.id, norm);
        if (isTestPath(norm)) testCands.push(candidate);
        else nonTestCands.push(candidate);
    }

    const callerIsTest = isTestPath(sourceFile);
    let survivors: SymbolInfo[];
    if (callerIsTest) {
        const sameFileTest = testCands.filter(c => files.get(c.id) === sourceFile);
        if (sameFileTest.length === 1) return sameFileTest[0];
        survivors = testCands.length > 0 ? testCands : nonTestCands;
    } else {
        survivors = nonTestCands;
    }
    if (survivors.length === 1) return survivors[0];
    if (survivors.length === 0) return null;
    if (!sourceFile) return null;

    const sameFile = survivors.filter(c => files.get(c.id) === sourceFile);
    if (sameFile.length === 1) return sameFile[0];
    if (sameFile.length > 1) return null;

    const callDir = path.posix.dirname(sourceFile);
    const sameDir = survivors.filter(c => path.posix.dirname(files.get(c.id)!) === callDir);
    if (sameDir.length === 1) return sameDir[0];
    if (sameDir.length > 1) return null;

    // 전체 정렬 대신 단일 패스로 최상위 2개 공통 접두사 점수만 추적한다.
    const callParts = callDir.split('/');
    let bestCand: SymbolInfo | null = null;
    let bestCommon = 0;
    let secondCommon = 0;
    for (let s = 0; s < survivors.length; s++) {
        const c = survivors[s];
        const parts = path.posix.dirname(files.get(c.id)!).split('/');
        const limit = Math.min(callParts.length, parts.length);
        let common = 0;
        while (common < limit && callParts[common] === parts[common]) common++;
        if (common > bestCommon) {
            secondCommon = bestCommon;
            bestCommon = common;
            bestCand = c;
        } else if (common > secondCommon) {
            secondCommon = common;
        }
    }

    if (bestCand && bestCommon > 0 && bestCommon > secondCommon) {
        return bestCand;
    }
    return null;
}
