import * as fs from 'fs';
import * as path from 'path';

/** package.json의 버전을 단일 출처(SSOT)로 읽어 확장과 MCP 서버 간 버전 드리프트를 방지한다. */
function loadAppVersion(): string {
    try {
        const pkgPath = path.resolve(__dirname, '../../package.json');
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (typeof parsed?.version === 'string' && parsed.version.trim()) {
            return parsed.version.trim();
        }
    } catch {
        // 번들 외부 실행 등 예외 상황에서만 기본 버전으로 폴백한다.
    }
    return '1.2.4';
}

export const APP_VERSION = loadAppVersion();

export const DEFAULT_EXCLUDED_FOLDERS = [
    '.git',
    '.svn',
    '.graphify',
    '.tools',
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
export const DEFAULT_MAX_DEPTH = 2;
export const DEFAULT_MAX_NODES = 30;
export const DEFAULT_MAX_CHARS = 10000;

export interface ExtensionConfig {
    autoIndex: boolean;
    excludedFolders: string[];
    maxFileSize: number;
}

export const defaultConfig: ExtensionConfig = {
    autoIndex: false,
    excludedFolders: DEFAULT_EXCLUDED_FOLDERS,
    maxFileSize: MAX_FILE_SIZE_BYTES
};
