import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'child_process';
import ignore, { Ignore } from 'ignore';
import { DEFAULT_EXCLUDED_FOLDERS } from '../common/config';
import { GraphData } from '../common/types';

/** 규칙이나 추출 로직이 바뀌면 디스크·프로세스 내 캐시의 원시 사실을 다시 추출한다. */
export const EXTRACTION_VERSION = 'graphify-0.9.128-local-1';
const POLICY_VERSION = 'source-policy-2';
const CONFIG_NAME = '.graphifyconfig.json';
export const SCOPE_NAME = '.graphifyscope.json';
const DEPENDENCY_DIRS = new Set([...DEFAULT_EXCLUDED_FOLDERS, '.metadata', '.yarn', '.pnpm',
    'site-packages', '__pycache__', '.gradle', '.m2', '.nuget', '.dart_tool', '.pub-cache',
    '.bundle', '.cache', 'bower_components', 'third_party', 'third-party'].map(name => name.toLowerCase()));
const IDE_METADATA_FILES = new Set(['artifacts.xml', 'content.xml', 'system_catalog.xml',
    'license.txt', 'open-source-licenses.txt', 'log.txt']);

/** 프로젝트별 소스 범위와 의존성 포함 예외, 외부 노드 표시를 지정한다. */
interface SourceConfig {
    sourceRoots?: string[];
    include?: string[];
    exclude?: string[];
    includeExternal?: boolean;
}

/** 포함 여부와 사용자에게 설명할 수 있는 제외 근거다. */
export interface SourceDecision { included: boolean; reason: string; }

/** 디렉터리에 귀속된 Git·그래프 규칙과 변경 확인용 파일 내용을 보관한다. */
interface RuleLayer { directory: string; git: Ignore; graph: Ignore; }

/** 경로를 비교용 POSIX 표기로 바꾸며 Windows의 대소문자 동등성을 유지한다. */
function pathKey(value: string): string {
    const normalized = value.replace(/\\/g, '/');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** 색인·Watch·캐시 조회가 공유하는 로컬 소스 범위 정책의 단일 소유자다. */
export class SourcePolicy {
    public readonly selection?: readonly string[];
    private readonly selected?: Set<string>;
    public readonly root: string;
    public readonly includeExternal: boolean;
    private readonly config: SourceConfig;
    private readonly includes: Ignore;
    private readonly excludes: Ignore;
    private readonly layers = new Map<string, RuleLayer>();
    private readonly inputs = new Map<string, string>();
    private readonly distributions = new Map<string, string>();
    private readonly headers = new Map<string, { stamp: string; external: boolean }>();
    private readonly tracked = new Map<string, Set<string>>();

    /** 실제 루트와 검증된 명시적 설정을 읽고 비교용 매처를 준비한다. */
    constructor(root: string) {
        this.root = fs.realpathSync(root);
        const scopePath = path.join(this.root, SCOPE_NAME);
        const scope = this.readInput(scopePath);
        if (!scope && fs.lstatSync(scopePath, { throwIfNoEntry: false })) throw Error(`${SCOPE_NAME}: 유효한 일반 파일이 필요합니다.`);
        if (scope) {
            const names = JSON.parse(scope).folders;
            if (!Array.isArray(names) || !names.length || names.some(name =>
                typeof name !== 'string' || !name || name === '..' || path.basename(name) !== name)) {
                throw Error(`${SCOPE_NAME}: 선택한 폴더 목록을 확인하세요.`);
            }
            this.selection = names;
            this.selected = new Set(names.map(pathKey));
        }
        const raw = this.readInput(path.join(this.root, CONFIG_NAME));
        this.config = raw ? JSON.parse(raw) : {};
        if (!this.config || typeof this.config !== 'object' || Array.isArray(this.config)) throw new Error(`${CONFIG_NAME}: 객체가 필요합니다.`);
        for (const key of ['sourceRoots', 'include', 'exclude'] as const) {
            const values = this.config[key];
            if (values !== undefined && (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !value.trim()))) {
                throw new Error(`${CONFIG_NAME}: ${key}는 비어 있지 않은 문자열 배열이어야 합니다.`);
            }
        }
        for (const sourceRoot of this.config.sourceRoots || []) {
            const relative = path.relative(this.root, path.resolve(this.root, sourceRoot));
            if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('sourceRoots는 프로젝트 내부 경로여야 합니다.');
        }
        if (this.config.includeExternal !== undefined && typeof this.config.includeExternal !== 'boolean') throw new Error('includeExternal은 불리언이어야 합니다.');
        this.includeExternal = this.config.includeExternal ?? false;
        this.includes = ignore({ ignorecase: process.platform === 'win32' }).add(this.config.include || []);
        this.excludes = ignore({ ignorecase: process.platform === 'win32' }).add(this.config.exclude || []);
    }

    /** 사용자가 확인한 범위만 저장하고 선택 중 외부에서 바뀐 설정은 보존한다. */
    public saveSelection(folders: string[]): boolean {
        const file = path.join(this.root, SCOPE_NAME);
        const previous = this.inputs.get(file);
        if (!folders.length || folders.some(name => !name || name === '..' || path.basename(name) !== name)) {
            throw Error('하나 이상의 폴더 또는 루트 파일을 선택하세요.');
        }
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat ? !stat.isFile() || fs.readFileSync(file, 'utf8') !== previous : previous) {
            throw Error('범위 설정이 변경되었습니다. 다시 선택하세요.');
        }
        if (JSON.stringify(this.selection) === JSON.stringify(folders)) return false;
        const temp = file + '.' + randomUUID() + '.tmp';
        fs.writeFileSync(temp, JSON.stringify({ folders }, null, 2) + '\n', { flag: 'wx' });
        fs.renameSync(temp, file);
        return true;
    }

    /** 무시 파일의 미존재도 기록해 나중에 생성되는 경우를 감지한다. */
    private readInput(file: string): string {
        let content = '';
        try { if (!fs.lstatSync(file).isSymbolicLink()) content = fs.readFileSync(file, 'utf8'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        this.inputs.set(file, content);
        return content;
    }

    /** 디렉터리별 규칙을 한 번만 읽으며 기존 그래프 규칙의 다중 세그먼트 매칭을 보존한다. */
    private layer(directory: string): RuleLayer {
        const previous = this.layers.get(directory);
        if (previous) return previous;
        const git = ignore({ ignorecase: process.platform === 'win32' }).add(this.readInput(path.join(directory, '.gitignore')));
        const graphText = this.readInput(path.join(directory, '.graphifyignore'));
        const graph = ignore({ ignorecase: process.platform === 'win32' }).add(graphText.split(/\r?\n/).map(line => {
            const negative = line.startsWith('!');
            const pattern = negative ? line.slice(1) : line;
            return pattern.includes('/') && !pattern.startsWith('/') && !pattern.startsWith('#')
                ? `${negative ? '!' : ''}**/${pattern}` : line;
        }));
        const result = { directory, git, graph };
        this.layers.set(directory, result);
        return result;
    }

    /** Git 추적 파일은 Git 전용 무시 규칙에서만 구제하고 의존성·명시적 제외는 유지한다. */
    private isTracked(relative: string, isDirectory: boolean): boolean {
        let directory = isDirectory ? path.resolve(this.root, relative) : path.dirname(path.resolve(this.root, relative));
        while (directory !== this.root && !fs.existsSync(path.join(directory, '.git'))) directory = path.dirname(directory);
        let tracked = this.tracked.get(directory);
        if (!tracked) {
            tracked = new Set();
            try {
                const output = execFileSync('git', ['ls-files', '-z', '--cached', '--', '.'], {
                    cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 5000,
                    maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore']
                });
                for (const file of output.split('\0').filter(Boolean)) {
                    const parts = pathKey(path.relative(this.root, path.join(directory, file))).split('/');
                    tracked.add(parts.join('/'));
                    while (parts.length > 1) { parts.pop(); tracked.add(`${parts.join('/')}/`); }
                }
            } catch { /* Git 없는 프로젝트는 로컬 무시 규칙만 적용한다. */ }
            this.tracked.set(directory, tracked);
        }
        return tracked.has(`${pathKey(relative)}${isDirectory ? '/' : ''}`);
    }

    /** 제품 이름만으로 제외하지 않고 런타임·IDE 배포 구조를 함께 확인한다. */
    private distribution(directory: string): string {
        const cached = this.distributions.get(directory);
        if (cached !== undefined) return cached;
        /** 같은 배포 루트 아래의 식별 파일 존재 여부만 확인한다. */
        const exists = (relative: string): boolean => fs.existsSync(path.join(directory, relative));
        let kind = '';
        if (exists('release') && (exists('bin/java') || exists('bin/java.exe')) && exists('lib')) kind = 'sdk-distribution';
        else if (exists('conf/server.xml') && exists('lib/catalina.jar')) kind = 'server-distribution';
        else if (exists('.eclipseproduct') && exists('configuration/config.ini') && exists('plugins')) kind = 'ide-distribution';
        else if (exists('.nupkg.metadata') || (path.basename(directory).toLowerCase() === 'obj' && exists('project.assets.json'))) kind = 'dependency-directory';
        else if (exists('ProjectSettings/ProjectVersion.txt') && exists('Assets') && exists('Library')) kind = 'unity-project';
        this.distributions.set(directory, kind);
        return kind;
    }

    /** 정확한 배포 파일명과 제품 헤더가 함께 있는 복사 라이브러리만 제외한다. */
    private isVendoredLibrary(file: string): boolean {
        const name = path.basename(file).toLowerCase();
        const products: Array<[RegExp, RegExp]> = [
            [/^highcharts(?:-more|-3d)?(?:\.src)?\.js$/, /Highcharts (?:JS|Stock|Maps|Gantt) v\d/i],
            [/^jquery(?:[-.]\d[\w.-]*)?\.js$/, /jQuery (?:JavaScript Library )?v?\d/i],
            [/^jquery-ui(?:[-.]\d[\w.-]*)?\.js$/, /(?:jQuery UI|jqueryui\.com)/i],
            [/^jquery\.ztree\.(?:core|all|excheck|exedit)(?:-\d[\w.-]*)?\.js$/, /JQuery zTree .*v\d/i],
            [/^bootstrap(?:\.bundle)?\.js$/, /Bootstrap v\d/i],
            [/^lodash(?:\.core|\.fp)?\.js$/, /lodash (?:<|v|\d)|lodash\.com/i],
            [/^moment(?:-with-locales)?\.js$/, /moment\.js|momentjs\.com/i],
            [/^d3(?:\.v\d+)?\.js$/, /(?:d3js\.org|d3 v\d)/i],
            [/^(?:vue(?:\.runtime)?(?:\.global|\.esm-browser)?|react(?:-dom)?(?:\.development|\.production)?)\.js$/, /(?:Vue\.js v\d|@license React|reactjs\.org)/i],
            [/^chart(?:\.umd|\.esm)?\.js$/, /Chart\.js v\d|chartjs\.org/i],
            [/^(?:angular|backbone|underscore|require|three|echarts|leaflet|tinymce|ckeditor)\.js$/, /(?:AngularJS v\d|Backbone\.js|Underscore\.js|RequireJS|threejs\.org|Apache ECharts|Leaflet \d|TinyMCE|CKEditor)/i]
        ];
        const match = products.find(([pattern]) => pattern.test(name));
        if (!match) return false;
        // 원본 라이브러리를 개발하는 저장소는 명시적 소스 범위 또는 include로 보존할 수 있다.
        const stat = fs.statSync(file);
        const stamp = `${stat.mtimeMs}:${stat.size}`;
        const cached = this.headers.get(file);
        if (cached?.stamp === stamp) return cached.external;
        const descriptor = fs.openSync(file, 'r');
        let header: string;
        try { const buffer = Buffer.alloc(8192); header = buffer.subarray(0, fs.readSync(descriptor, buffer, 0, buffer.length, 0)).toString('utf8'); }
        finally { fs.closeSync(descriptor); }
        const external = match[1].test(header);
        this.headers.set(file, { stamp, external });
        return external;
    }

    /** 포함 패턴의 고정 접두사에 도달하는 경로만 열어 무관한 의존성 전체 순회를 방지한다. */
    private canReachInclude(relative: string): boolean {
        const directory = pathKey(relative).replace(/\/$/, '');
        return (this.config.include || []).some(pattern => {
            if (pattern.startsWith('!')) return false;
            const normalized = pathKey(pattern.replace(/^\//, ''));
            const fixed = normalized.split(/[*?[]/)[0].replace(/\/$/, '');
            // 경로 없는 파일명과 선행 와일드카드는 위치를 좁힐 근거가 없다.
            if (!fixed || !normalized.includes('/')) return true;
            return fixed === directory || fixed.startsWith(`${directory}/`) || directory.startsWith(`${fixed}/`);
        });
    }

    /** vendor라는 업무 도메인 이름을 보존하고 패키지 설치 근거가 있는 vendor만 제외한다. */
    private hasInstalledVendor(parts: string[], startIndex = 0): boolean {
        for (let index = startIndex; index < parts.length; index++) {
            if (parts[index].toLowerCase() !== 'vendor') continue;
            const owner = path.join(this.root, ...parts.slice(0, index));
            if (['composer.json', 'go.mod', 'Gemfile', 'Cargo.toml'].some(name => fs.existsSync(path.join(owner, name)))
                || fs.existsSync(path.join(owner, parts[index], 'modules.txt'))) return true;
        }
        return false;
    }

    /** 경로 경계·명시적 설정·배포 구조·하위 무시 규칙 순서로 포함 여부를 판정한다. */
    public decide(file: string, isDirectory = false, picking = false): SourceDecision {
        const absolute = path.resolve(file);
        const relative = path.relative(this.root, absolute).split(path.sep).join('/');
        /** 제외 근거를 모든 호출자에게 동일한 구조로 전달한다. */
        const reject = (reason: string): SourceDecision => ({ included: false, reason });
        if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) return reject('outside-root');
        const parts = relative.split('/').filter(Boolean);
        if (pathKey(relative) === SCOPE_NAME) return reject('internal-artifact');
        // 선택창에서는 이전 선택을 해제해도 기존 제외 규칙은 계속 적용한다.
        if (!picking && this.selected && parts.length) {
            const key = parts.length === 1 && !isDirectory ? '.' : pathKey(parts[0]);
            if (!this.selected.has(key)) return reject('outside-selection');
        }
        if (parts.some(part => ['.git', '.svn', '.tools', '.graphify', '.mcp'].includes(part.toLowerCase()))) return reject('internal-artifact');
        try {
            if (fs.lstatSync(absolute).isSymbolicLink()) return reject('symlink');
            const actual = path.relative(this.root, fs.realpathSync(absolute));
            if (actual === '..' || actual.startsWith(`..${path.sep}`) || path.isAbsolute(actual)) return reject('outside-root');
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        const candidate = `${relative}${isDirectory && relative ? '/' : ''}`;
        if (candidate && this.excludes.ignores(candidate)) return reject('explicit-exclude');
        const included = candidate && this.includes.ignores(candidate);
        const roots = this.config.sourceRoots?.map(value => pathKey(path.relative(this.root, path.resolve(this.root, value))));
        const relKey = pathKey(relative);
        if (roots?.length && !roots.some(value => !value || relKey === value || relKey.startsWith(`${value}/`) || (isDirectory && value.startsWith(`${relKey}/`)))) return reject('outside-source-roots');
        const inSourceRoot = roots?.some(value => !value || relKey === value || relKey.startsWith(`${value}/`));
        // 포함 규칙의 자손에 도달할 수 있도록 디렉터리는 보존하고 실제 파일에서 다시 판정한다.
        const traverseInclude = isDirectory && (this.canReachInclude(relative) || roots?.some(value => value.startsWith(`${relKey}/`)));
        const selectedRoot = roots?.filter(value => !value || relKey === value || relKey.startsWith(`${value}/`)).sort((a, b) => b.length - a.length)[0];
        const sourceParts = selectedRoot !== undefined ? parts.slice(selectedRoot.split('/').filter(Boolean).length) : parts;
        const sourceStart = parts.length - sourceParts.length;
        if (!included && !traverseInclude && (sourceParts.some(part => DEPENDENCY_DIRS.has(part.toLowerCase()))
            || this.hasInstalledVendor(parts, sourceStart))) return reject('dependency-directory');
        if (!included && !inSourceRoot && !traverseInclude) {
            if (parts.some(part => DEPENDENCY_DIRS.has(part.toLowerCase())) || /(?:^|\/)(?:node_modules|site-packages)(?:\/|$)/i.test(pathKey(this.root)) || DEPENDENCY_DIRS.has(path.basename(this.root).toLowerCase())) return reject('dependency-directory');
            let directory = this.root;
            // 일반 파일 자체를 배포 폴더로 취급하면 존재할 수 없는 하위 경로를 매번 검사하게 된다.
            for (let index = 0; index < parts.length || (isDirectory && index === parts.length); index++) {
                const kind = this.distribution(directory);
                if (kind && kind !== 'ide-distribution' && kind !== 'unity-project') return reject(kind);
                if (kind === 'ide-distribution' && (['plugins', 'features', 'configuration', 'p2', 'dropins'].includes((parts[index] || '').toLowerCase())
                    || (index === parts.length - 1 && IDE_METADATA_FILES.has(parts[index].toLowerCase())))) return reject(kind);
                if (kind === 'unity-project' && ['library', 'temp', 'logs', 'obj'].includes((parts[index] || '').toLowerCase())) return reject('generated-directory');
                if (index < parts.length) directory = path.join(directory, parts[index]);
            }
        }
        if (included) return { included: true, reason: 'explicit-include' };
        let gitIgnored = false;
        let graphIgnored = false;
        let gitParentExcluded = false;
        let graphParentExcluded = false;
        let directory = this.root;
        for (let index = 0; index < parts.length; index++) {
            const layer = this.layer(directory);
            const local = `${parts.slice(index).join('/')}${isDirectory ? '/' : ''}`;
            const gitResult = layer.git.test(local);
            const graphResult = layer.graph.test(local);
            // 제외된 부모의 하위 무시 파일은 자손을 다시 포함시킬 수 없다.
            for (let parent = index + 1; parent < parts.length; parent++) {
                const ancestor = `${parts.slice(index, parent).join('/')}/`;
                gitParentExcluded ||= layer.git.ignores(ancestor);
                graphParentExcluded ||= layer.graph.ignores(ancestor);
            }
            if (gitResult.ignored || gitResult.unignored) gitIgnored = gitResult.ignored;
            if (graphResult.ignored || graphResult.unignored) graphIgnored = graphResult.ignored;
            directory = path.join(directory, parts[index]);
        }
        if ((graphIgnored || graphParentExcluded) && !traverseInclude) return reject('graphifyignore');
        if ((gitIgnored || gitParentExcluded) && !traverseInclude && !this.isTracked(relative, isDirectory)) return reject('gitignore');
        if (!isDirectory && !inSourceRoot && fs.existsSync(absolute) && this.isVendoredLibrary(absolute)) return reject('vendored-library');
        return { included: true, reason: 'source' };
    }

    /** 정책 파일은 제외 영역을 포함해 변경 시 전체 정책을 다시 평가하도록 구분한다. */
    public isPolicyFile(file: string): boolean {
        return file === path.join(this.root, SCOPE_NAME) || ['.gitignore', '.graphifyignore', CONFIG_NAME].includes(path.basename(file));
    }

    /** 읽었던 무시·설정 파일의 생성·수정·삭제를 확인해 장기 실행 스냅샷을 무효화한다. */
    public isCurrent(): boolean {
        for (const [file, previous] of this.inputs) {
            let current = '';
            try { if (!fs.lstatSync(file).isSymbolicLink()) current = fs.readFileSync(file, 'utf8'); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            if (current !== previous) return false;
        }
        return true;
    }

    /** 탐색 순서와 무관한 정책 지문을 캐시 메타데이터에 기록한다. */
    public fingerprint(): string {
        return createHash('sha256').update(POLICY_VERSION).update(JSON.stringify([...this.inputs]
            .map(([file, content]) => [pathKey(path.relative(this.root, file)), content])
            .sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
    }

    /** 캐시에 기록할 무시 파일 집합을 프로젝트 상대 경로로 반환한다. */
    public inputPaths(): string[] {
        return [...this.inputs.keys()].map(file => path.relative(this.root, file).split(path.sep).join('/')).sort();
    }

    /** 캐시의 검증된 프로젝트 내부 정책 경로만 다시 읽어 같은 지문 범위를 복원한다. */
    public restoreInputs(files: string[]): void {
        for (const file of files) {
            const absolute = path.resolve(this.root, file);
            const relative = path.relative(this.root, absolute);
            if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !this.isPolicyFile(absolute)) continue;
            const realParent = fs.existsSync(path.dirname(absolute)) ? fs.realpathSync(path.dirname(absolute)) : path.dirname(absolute);
            const parentRelative = path.relative(this.root, realParent);
            if (parentRelative === '..' || parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) continue;
            this.readInput(absolute);
        }
    }
}

/** 파일 소유권을 한 번 판정해 캐시의 제외 소스와 그에 매달린 관계를 정리한다. */
export function filterGraphSources(data: GraphData, policy: SourcePolicy): GraphData {
    const candidates = new Set(data.files || []);
    for (const symbol of Object.values(data.symbols)) candidates.add(symbol.filePath);
    for (const relation of Object.values(data.extractedRelations || data.relations)) candidates.add(relation.sourceId.split('::')[0]);
    const allowed = new Set([...candidates].filter(file => policy.decide(file).included));
    const symbols = Object.fromEntries(Object.entries(data.symbols).filter(([, symbol]) => allowed.has(symbol.filePath)));
    /** 이미 해석된 관계와 원시 사실을 각각 걸러 서로의 대상·식별자를 덮어쓰지 않는다. */
    const filterRelations = (relations: GraphData['relations']): GraphData['relations'] => Object.fromEntries(
        Object.entries(relations).filter(([, relation]) => {
            const targetFile = relation.targetId.split('::')[0];
            return allowed.has(relation.sourceId.split('::')[0])
                && (relation.kind === 'import' || !candidates.has(targetFile) || allowed.has(targetFile));
        }).map(([id, relation]) => [id, { ...relation }]));
    const relations = filterRelations(data.relations);
    return { ...data, files: [...allowed], symbols, relations,
        extractedRelations: data.extractedRelations ? filterRelations(data.extractedRelations) : undefined,
        fileStamps: Object.fromEntries(Object.entries(data.fileStamps || {}).filter(([file]) => allowed.has(file))),
        parseErrorFiles: (data.parseErrorFiles || []).filter(file => allowed.has(file)), includeExternal: policy.includeExternal };
}
