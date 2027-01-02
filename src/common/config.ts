import * as fs from 'fs';
import * as path from 'path';

/** package.json의 버전을 단일 진실 원천(SSOT)으로 읽어 확장과 MCP 서버 간 버전 드리프트를 방지한다. */
function readPackageVersion(): string {
    if (process.env.LIGHTWEIGHT_GRAPH_VERSION) return process.env.LIGHTWEIGHT_GRAPH_VERSION;
    try {
        const pkgPath = path.resolve(__dirname, '../../package.json');
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
        if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
    } catch { /* 런타임 조회 실패 시 기본값 사용 */ }
    return '0.0.0';
}

export const APP_VERSION = readPackageVersion();

export const DEFAULT_EXCLUDED_FOLDERS = [
    '.git',
    '.svn',
    '.tools',
    '.graphify',
    '.zword',
    '.mcp',
    '.test',
    '.build',
    'VSCode AMI Tunning',
    'node_modules',
    '.venv',
    'venv',
    'dist',
    'build',
    'target',
    '.next',
    'coverage',
    'out'
];

export const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2MB
export const DEFAULT_MAX_CHARS = 10000;
