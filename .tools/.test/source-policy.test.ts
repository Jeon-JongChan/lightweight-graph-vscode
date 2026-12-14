import * as fs from 'fs';
import * as path from 'path';
import { SourcePolicy } from '../../src/core/source-policy';
import { buildProjectIndex, ProjectWatcher } from '../../src/core/build';
import { GraphMcpServer } from '../../src/mcp/server';
import { GraphWorkspaceStore } from '../../src/storage/cache';
import { execFileSync } from 'child_process';
import { GraphTools } from '../../src/mcp/tools';

/** 격리된 fixture를 만들고 검사 종료 시 해당 디렉터리만 정리한다. */
async function withFixture(check: (root: string, write: (file: string, content?: string) => void) => Promise<void>): Promise<void> {
    const root = fs.mkdtempSync(path.join(__dirname, 'policy-fixture-'));
    /** 테스트 파일의 부모를 준비하고 지정된 내용만 저장한다. */
    const write = (file: string, content = 'function example() {}'): void => {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
    };
    try { await check(root, write); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('공통 정책은 중첩 의존성을 제외하고 사용자 lib 코드를 보존한다', () => {
    const root = fs.mkdtempSync(path.join(__dirname, 'policy-fixture-'));
    try {
        fs.mkdirSync(path.join(root, 'app/node_modules/pkg'), { recursive: true });
        fs.mkdirSync(path.join(root, 'app/lib'), { recursive: true });
        fs.writeFileSync(path.join(root, 'app/node_modules/pkg/index.js'), 'function external() {}');
        fs.writeFileSync(path.join(root, 'app/lib/index.js'), 'function local() {}');
        const policy = new SourcePolicy(root);
        expect(policy.decide(path.join(root, 'app/node_modules/pkg/index.js')).included).toBe(false);
        expect(policy.decide(path.join(root, 'app/lib/index.js')).included).toBe(true);
    } finally {
        // 이 검사에서 생성한 고유 fixture 디렉터리만 정리한다.
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('제품 버전·상위 폴더 이름에 의존하지 않고 SDK와 IDE 영역만 제외한다', async () => {
    await withFixture(async (root, write) => {
        write('tools/runtime/release', 'JAVA_VERSION="99"');
        write('tools/runtime/bin/java.exe', '');
        write('tools/runtime/lib/example.js');
        write('workbench/.eclipseproduct', 'name=IDE');
        write('workbench/configuration/config.ini', '');
        write('workbench/plugins/plugin/index.js');
        write('workbench/artifacts.xml', '<repository/>');
        write('workbench/my-project/src/index.js');
        write('server/conf/server.xml', '<Server/>');
        write('server/lib/catalina.jar', '');
        write('server/webapps/examples/index.js');
        const policy = new SourcePolicy(root);
        expect(policy.decide(path.join(root, 'tools/runtime/lib/example.js')).reason).toBe('sdk-distribution');
        expect(policy.decide(path.join(root, 'workbench/plugins/plugin/index.js')).reason).toBe('ide-distribution');
        expect(policy.decide(path.join(root, 'workbench/artifacts.xml')).reason).toBe('ide-distribution');
        expect(policy.decide(path.join(root, 'workbench/my-project/src/index.js')).included).toBe(true);
        expect(policy.decide(path.join(root, 'server/webapps/examples/index.js')).reason).toBe('server-distribution');
    });
});

test('하위 Git 규칙은 제외된 부모를 복구하지 않으며 정책 파일 변경을 감지한다', async () => {
    await withFixture(async (root, write) => {
        write('.gitignore', 'generated/\n');
        write('generated/.gitignore', '!keep.ts\n');
        write('generated/keep.ts', 'export const keep = 1;');
        write('app/.gitignore', 'ignored.ts\n');
        write('app/ignored.ts');
        write('app/keep.ts');
        const policy = new SourcePolicy(root);
        expect(policy.decide(path.join(root, 'generated/keep.ts')).included).toBe(false);
        expect(policy.decide(path.join(root, 'app/ignored.ts')).included).toBe(false);
        expect(policy.decide(path.join(root, 'app/keep.ts')).included).toBe(true);
        expect(policy.isCurrent()).toBe(true);
        write('app/.graphifyignore', 'keep.ts\n');
        expect(policy.isCurrent()).toBe(false);
        expect(new SourcePolicy(root).decide(path.join(root, 'app/keep.ts')).included).toBe(false);
    });
});

test('복사 라이브러리와 사용자 차트·래퍼를 구분하고 명시적 포함 예외를 적용한다', async () => {
    await withFixture(async (root, write) => {
        write('public/highcharts.js', '/* Highcharts JS v99.0.0 */\nfunction vendor() {}');
        write('public/jquery-ui-1.12.1.custom.js', '/* http://jqueryui.com */\nfunction vendor() {}');
        write('public/highcharts-border-radius.js', 'function wrapper() {}');
        write('src/LineChart.js', 'function render() {}');
        const policy = new SourcePolicy(root);
        expect(policy.decide(path.join(root, 'public/highcharts.js')).reason).toBe('vendored-library');
        expect(policy.decide(path.join(root, 'public/jquery-ui-1.12.1.custom.js')).reason).toBe('vendored-library');
        expect(policy.decide(path.join(root, 'public/highcharts-border-radius.js')).included).toBe(true);
        expect(policy.decide(path.join(root, 'src/LineChart.js')).included).toBe(true);
        write('.graphifyconfig.json', JSON.stringify({ include: ['public/highcharts.js', 'vendor/ours/**'] }));
        write('vendor/ours/index.js');
        const configured = new SourcePolicy(root);
        expect(configured.decide(path.join(root, 'public/highcharts.js')).included).toBe(true);
        expect(configured.decide(path.join(root, 'vendor'), true).included).toBe(true);
        expect(configured.decide(path.join(root, 'vendor/ours/index.js')).included).toBe(true);
    });
});

test('전체·증분 색인과 기존 MCP 캐시에 같은 정책을 적용하고 외부 간선을 숨긴다', async () => {
    await withFixture(async (root, write) => {
        write('src/app.ts', 'import "react"; export function app() { return 1; }');
        write('public/highcharts.js', '/* Highcharts JS v99.0.0 */\nfunction vendor() {}');
        write('lib/local.ts', 'export function local() { return 1; }');
        const result = await buildProjectIndex(root, path.resolve(__dirname, '../..'));
        const first = JSON.parse(fs.readFileSync(result.graphPath, 'utf8'));
        expect(first.nodes.some((node: { external?: boolean }) => node.external)).toBe(false);
        expect(first.nodes.some((node: { label: string }) => node.label === 'vendor')).toBe(false);
        const second = await buildProjectIndex(root, path.resolve(__dirname, '../..'));
        expect(second.filesReused).toBeGreaterThan(0);
        const statusServer = new GraphMcpServer(root);
        expect(JSON.parse(await statusServer.executeCliCommand('status', [root])).needsRebuild).toBe(false);
        expect(JSON.parse(fs.readFileSync(second.graphPath, 'utf8'))).toEqual(first);
        const store = new GraphWorkspaceStore(root);
        const cached = await store.load();
        const oldVersion = { ...cached!, extractionVersion: 'old' };
        await store.save(oldVersion);
        const regenerated = await buildProjectIndex(root, path.resolve(__dirname, '../..'));
        expect(regenerated.filesReused).toBe(0);
        const server = new GraphMcpServer(root);
        expect(JSON.parse(await server.executeCliCommand('search', ['local', root]))).toHaveLength(1);
        write('.graphifyignore', 'lib/\n');
        expect(JSON.parse(await server.executeCliCommand('search', ['local', root]))).toHaveLength(0);
        const watcher = new ProjectWatcher(root, root);
        expect(watcher.shouldTrackFile(path.join(root, 'lib/local.ts'))).toBe(false);
        expect(watcher.shouldTrackFile(path.join(root, '.gitignore'))).toBe(true);
        write('.graphifyconfig.json', JSON.stringify({ includeExternal: true }));
        const external = await buildProjectIndex(root, path.resolve(__dirname, '../..'));
        const graph = JSON.parse(fs.readFileSync(external.graphPath, 'utf8'));
        expect(graph.nodes.some((node: { external?: boolean }) => node.external)).toBe(true);
    });
});

test('여러 생태계의 설치·생성 영역을 제외하고 일반 packages·plugins는 보존한다', async () => {
    await withFixture(async (root, write) => {
        const dependencies = ['nested/.venv/site-packages/lib/a.py', 'node/.yarn/cache/a.js',
            'java/.gradle/cache/a.java', 'php/vendor/pkg/a.php', 'native/third_party/pkg/a.cpp',
            'dart/.pub-cache/pkg/a.dart'];
        for (const file of dependencies) write(file);
        write('php/composer.json', '{}');
        write('dotnet/packages/pkg/.nupkg.metadata', '{}');
        write('dotnet/packages/pkg/lib/a.cs');
        write('game/ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 99');
        write('game/Assets/Player.cs');
        write('game/Library/PackageCache/a.cs');
        write('packages/internal/index.ts');
        write('plugins/local/index.js');
        const policy = new SourcePolicy(root);
        for (const file of dependencies) expect(policy.decide(path.join(root, file)).included).toBe(false);
        expect(policy.decide(path.join(root, 'dotnet/packages/pkg/lib/a.cs')).included).toBe(false);
        expect(policy.decide(path.join(root, 'game/Library/PackageCache/a.cs')).included).toBe(false);
        for (const file of ['game/Assets/Player.cs', 'packages/internal/index.ts', 'plugins/local/index.js']) {
            expect(policy.decide(path.join(root, file)).included).toBe(true);
        }
    });
});

test('Git 추적 예외는 의존성을 되살리지 않으며 Windows 경로 대소문자를 정규화한다', async () => {
    await withFixture(async (root, write) => {
        write('.gitignore', 'generated/\nnode_modules/\n');
        write('generated/tracked.ts', 'export const tracked = 1;');
        write('generated/untracked.ts', 'export const untracked = 1;');
        write('node_modules/pkg/index.js');
        execFileSync('git', ['init', '--quiet', root], { windowsHide: true, stdio: 'pipe' });
        execFileSync('git', ['-C', root, 'add', '-f', 'generated/tracked.ts', 'node_modules/pkg/index.js'], { windowsHide: true, stdio: 'pipe' });
        const policy = new SourcePolicy(root);
        expect(policy.decide(path.join(root, 'generated/tracked.ts')).included).toBe(true);
        expect(policy.decide(path.join(root, 'generated/untracked.ts')).included).toBe(false);
        expect(policy.decide(path.join(root, 'node_modules/pkg/index.js')).included).toBe(false);
        const watcher = new ProjectWatcher(root, root);
        expect(watcher.shouldTrackFile(path.join(root, 'NODE_MODULES/pkg/index.js'))).toBe(false);
        expect(watcher.shouldTrackFile(path.join(root, 'node_modules/pkg/.gitignore'))).toBe(false);
        expect(new SourcePolicy(path.join(root, 'node_modules')).decide(path.join(root, 'node_modules/pkg/index.js')).included).toBe(false);
    });
});

test('Graphify 정확도 변경은 overload 구현 위치와 require 소유 범위·반복 위치를 보존한다', async () => {
    await withFixture(async (root, write) => {
        write('src/overloads.py', ['from typing import overload', '@overload', 'def convert(value: int) -> int: ...',
            '@overload', 'def convert(value: str) -> str: ...', 'def convert(value):', '    return value'].join('\n'));
        write('src/target.js', 'export function target() { return 1; }');
        write('src/main.js', 'export function run() { return [require("./target"), require("./target")]; }');
        const result = await buildProjectIndex(root, path.resolve(__dirname, '../..'));
        const data = (await new GraphWorkspaceStore(root).load())!;
        const symbol = Object.values(data.symbols).find(symbol => symbol.name === 'convert')!;
        expect(symbol.range.start.line).toBe(5);
        const imports = Object.values(data.relations).filter(relation => relation.kind === 'import' && relation.sourceId.endsWith('::run'));
        expect(imports).toHaveLength(2);
        expect(imports.every(relation => relation.targetId === path.join(root, 'src/target.js'))).toBe(true);
        expect(Object.values(data.extractedRelations!).filter(relation => relation.kind === 'import' && relation.sourceId.endsWith('::run')).every(relation => relation.targetId !== path.join(root, 'src/target.js'))).toBe(true);
        const server = new GraphMcpServer(root);
        expect(await server.executeCliCommand('def', ['convert', root])).toBe('src/overloads.py:6 convert');
        expect(await server.executeCliCommand('outline', ['src/overloads.py', root])).toContain('src/overloads.py:6 function convert');
        const tools = new GraphTools(() => data, () => root);
        expect(tools.getDependencies('src/overloads.py').some(relation => relation.targetId === 'typing')).toBe(false);
        expect(result.filesIndexed).toBeGreaterThan(0);
    });
});

test('끊어진 TS 별칭은 외부 설치 파일을 읽지 않고 내부 워크스페이스 패키지로 폴백한다', async () => {
    await withFixture(async (root, write) => {
        write('tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@local/core': ['missing/core.ts'] } } }));
        write('packages/core/package.json', JSON.stringify({ name: '@local/core', exports: { '.': { import: './src/index.ts' } } }));
        write('packages/core/src/index.ts', 'export function greet() { return 1; }');
        write('app.ts', 'import { greet } from "@local/core"; export function app() { return greet(); }');
        await buildProjectIndex(root, path.resolve(__dirname, '../..'));
        const data = (await new GraphWorkspaceStore(root).load())!;
        expect(Object.values(data.relations).some(relation => relation.kind === 'import' && relation.targetId === path.join(root, 'packages/core/src/index.ts'))).toBe(true);
        expect(Object.values(data.relations).some(relation => relation.kind === 'call' && relation.targetId === `${path.join(root, 'packages/core/src/index.ts')}::greet`)).toBe(true);
    });
});

test('Java 도메인의 vendor 코드는 보존하고 매니페스트가 있는 설치 vendor만 제외한다', async () => {
    await withFixture(async (root, write) => {
        write('backend/src/main/java/device/vendor/dao/DeviceVendorDao.java', 'class DeviceVendorDao {}');
        write('backend/src/main/java/device/vendor/service/DeviceVendorService.java', 'class DeviceVendorService {}');
        write('php/composer.json', '{}');
        write('php/vendor/pkg/Library.php', '<?php class Library {}');
        write('go/go.mod', 'module example.local/app\n');
        write('go/vendor/pkg/library.go', 'package library');
        const policy = new SourcePolicy(root);
        expect(policy.decide(path.join(root, 'backend/src/main/java/device/vendor/dao/DeviceVendorDao.java')).included).toBe(true);
        expect(policy.decide(path.join(root, 'backend/src/main/java/device/vendor/service/DeviceVendorService.java')).included).toBe(true);
        expect(policy.decide(path.join(root, 'php/vendor/pkg/Library.php')).included).toBe(false);
        expect(policy.decide(path.join(root, 'go/vendor/pkg/library.go')).included).toBe(false);
    });
});

test('소스 루트는 자체 라이브러리를 보존하되 내부 node_modules까지 허용하지 않는다', async () => {
    await withFixture(async (root, write) => {
        write('.graphifyconfig.json', JSON.stringify({ sourceRoots: ['vendor/ours'] }));
        write('vendor/ours/highcharts.js', '/* Highcharts JS v99 */\nfunction own() {}');
        write('vendor/ours/node_modules/dep/index.js');
        write('outside/index.js');
        const policy = new SourcePolicy(root);
        expect(policy.decide(path.join(root, 'vendor'), true).included).toBe(true);
        expect(policy.decide(path.join(root, 'vendor/ours/highcharts.js')).included).toBe(true);
        expect(policy.decide(path.join(root, 'vendor/ours/node_modules/dep/index.js')).included).toBe(false);
        expect(policy.decide(path.join(root, 'outside/index.js')).included).toBe(false);
    });
});
