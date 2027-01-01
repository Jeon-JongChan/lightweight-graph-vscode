/** A Graphify directory is consent to the default, not a place to put a graph
 * just because VS Code opened a folder. Only explicit actions write these files. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export type Feature = 'watch' | 'mcp';
interface Choice { auto: boolean; warning?: string }
interface Snapshot { value: boolean; stat: fs.Stats }
interface Marker { dir: string; stat: fs.Stats }
export interface ProjectPolicy {
    kind: 'untrusted' | 'unmarked' | 'marked' | 'unsafe';
    marker?: string;
    watch: Choice;
    mcp: Choice;
}
export function stateName(feature: Feature): string {
    return `lightweight-graph-mcp.${feature}.json`;
}
const LIMIT = 4096;
const owner = 'lightweight-graph-mcp/autostart';

function lstat(file: string): fs.Stats | undefined {
    try { return fs.lstatSync(file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}
function directory(dir: string): fs.Stats | undefined {
    const stat = lstat(dir);
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error(`일반 폴더가 아닙니다: ${dir}`);
    return stat;
}
function markers(root: string): Marker[] {
    if (!path.isAbsolute(root)) throw Error('작업 폴더의 절대 경로가 필요합니다.');
    const real = fs.realpathSync(root);
    if (!directory(real)) throw Error('작업 폴더를 찾을 수 없습니다.');
    const primary = path.join(real,'.graphify'), tools = path.join(real,'.tools');
    const dirs: Marker[] = [];
    const direct = directory(primary);
    if (direct) dirs.push({dir:primary,stat:direct});
    if (directory(tools)) {
        const legacy = path.join(tools,'.graphify'), stat = directory(legacy);
        if (stat) dirs.push({dir:legacy,stat});
    }
    return dirs;
}
function sameFile(a: fs.Stats, b: fs.Stats): boolean {
    return a.dev === b.dev && a.ino === b.ino;
}
function sameStat(a: fs.Stats, b: fs.Stats): boolean {
    return sameFile(a,b) && a.nlink === b.nlink && a.size === b.size &&
        a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function sameSnapshot(a?: Snapshot, b?: Snapshot): boolean {
    return !a || !b ? a === b : a.value === b.value && sameStat(a.stat,b.stat);
}
function sameMarkers(a: Marker[], b: Marker[]): boolean {
    return a.length === b.length && a.every((m,i) => m.dir === b[i].dir && sameFile(m.stat,b[i].stat));
}
/** Absent and corrupt are distinct; never opt users back in on a parse failure.
 * Hardlinked preferences are not uniquely project-owned state and are rejected. */
function readChoice(file: string, feature: Feature): Snapshot | undefined {
    const stat = lstat(file);
    if (!stat) return;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > LIMIT) throw Error(`잘못된 자동 시작 설정: ${file}`);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
        const actual = fs.fstatSync(fd);
        if (!actual.isFile() || !sameStat(actual,stat) || actual.size > LIMIT) throw Error('설정 파일이 변경되었습니다.');
        const data = Buffer.alloc(LIMIT + 1);
        let count = 0;
        while (count < data.length) {
            const n = fs.readSync(fd, data, count, data.length-count, null);
            if (!n) break;
            count += n;
        }
        if (count > LIMIT || !sameStat(actual,fs.fstatSync(fd))) throw Error('설정 파일이 변경되었거나 너무 큽니다.');
        const v = JSON.parse(data.toString('utf8',0,count));
        if (!v || Object.keys(v).length !== 4 || v.schema !== owner || v.version !== 1 ||
            v.feature !== feature || typeof v.autoStart !== 'boolean') throw Error('알 수 없는 설정 형식입니다.');
        return {value:v.autoStart, stat:actual};
    } catch (e) {
        throw Error(`${file}: ${e}`);
    } finally { fs.closeSync(fd); }
}
function choice(dirs: Marker[], feature: Feature): Choice {
    try {
        // Validate all existing copies, not just the first. A surviving explicit
        // stop is safer than an earlier Start in a conflicting directory.
        const states = dirs.map(m => readChoice(path.join(m.dir,stateName(feature)),feature));
        return {auto:!states.some(s => s?.value === false)};
    } catch (e) { return {auto:false, warning:String(e)}; }
}
export function inspectProject(root: string, trusted: boolean): ProjectPolicy {
    const off = {auto:false};
    if (!trusted) return {kind:'untrusted',watch:off,mcp:off};
    try {
        const dirs = markers(root);
        if (!dirs.length) return {kind:'unmarked',watch:off,mcp:off};
        return {kind:'marked',marker:dirs[0].dir,watch:choice(dirs,'watch'),mcp:choice(dirs,'mcp')};
    } catch (e) {
        const blocked = {auto:false, warning:String(e)};
        return {kind:'unsafe',watch:blocked,mcp:blocked};
    }
}
// When link is unsupported by a volume (e.g. FAT/exFAT), exclusive creation
// remains no-overwrite, unlike rename-to-an-unexpected-new-file. An interruption
// may leave an invalid new file, but readers treat that as OFF until repaired.
const linkUnavailable = new Set(['ENOTSUP','EOPNOTSUPP','ENOSYS','EPERM','EXDEV']);
function publishNew(temporary: string, dest: string, payload: string, safe: () => void): void {
    try { fs.linkSync(temporary,dest); }
    catch (e) {
        if (!linkUnavailable.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
        safe();
        const fd = fs.openSync(dest,'wx',0o600);
        try { fs.writeFileSync(fd,payload); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
    }
}

/** Explicit actions mirror the chosen feature in existing marker directories.
 * Separate files avoid cross-feature lost updates. Stop dominates conflicts (a
 * failed multi-directory rearm therefore remains off while any stop survives).
 * No directory is ever created merely for settings. */
export function setAutoStart(root: string, trusted: boolean, feature: Feature, auto: boolean): void {
    if (!trusted) throw Error('신뢰한 Graphify 프로젝트에서만 설정을 저장할 수 있습니다.');
    const dirs = markers(root);
    if (!dirs.length) throw Error('Graphify 폴더가 없어 설정을 저장할 수 없습니다.');
    // Read and validate everyone before making any change, including fallback.
    const records = dirs.map(m => ({marker:m, snapshot:readChoice(path.join(m.dir,stateName(feature)),feature)}));
    if (auto && records.every(r => r.snapshot?.value !== false)) return;
    const payload = JSON.stringify({schema:owner,version:1,feature,autoStart:auto})+'\n';
    for (const {marker,snapshot} of records) {
        if (snapshot?.value === auto) continue;
        const dest = path.join(marker.dir,stateName(feature));
        const temporary = path.join(marker.dir,`.${stateName(feature)}.${randomUUID()}.tmp`);
        // Detect marker removal/replacement and changed state before publishing.
        const safe = () => {
            if (!sameMarkers(dirs,markers(root)) || !sameSnapshot(snapshot,readChoice(dest,feature))) {
                throw Error('설정이 다른 창에서 변경되었습니다. 다시 시도하세요.');
            }
        };
        safe();
        const fd = fs.openSync(temporary,'wx',0o600);
        try {
            try { fs.writeFileSync(fd,payload); fs.fsyncSync(fd); }
            finally { fs.closeSync(fd); }
            safe();
            if (!snapshot) publishNew(temporary,dest,payload,safe);
            else fs.renameSync(temporary,dest);
        } finally {
            // Do not follow a now-replaced marker when cleaning a temporary path.
            let stillOwned = false;
            try { stillOwned = markers(root).some(m => m.dir === marker.dir && sameFile(m.stat,marker.stat)); } catch { /* fail closed */ }
            if (stillOwned) fs.rmSync(temporary,{force:true});
        }
    }
}
