// content-update 的单测：tar.gz 解包 / integrity 校验 / 版本目录与指针切换 / 回退内嵌快照。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';

import {
    contentDirOf,
    extractTarGz,
    installContentVersion,
    resolveContent,
    runtimeRootOf,
    verifyIntegrity,
} from '../src/content-update';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy-content-update-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ── 测试用的最小 ustar 打包器（只含普通文件 / 目录）──────────────────────────────

function headerOf(name: string, size: number, mode: number, type: string): Buffer {
    const b = Buffer.alloc(512);
    b.write(name, 0, 100, 'utf8');
    b.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8);
    b.write('0000000\0', 108, 8);
    b.write('0000000\0', 116, 8);
    b.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
    b.write('00000000000\0', 136, 12);
    b.write('        ', 148, 8);
    b.write(type, 156, 1);
    b.write('ustar\0', 257, 6);
    b.write('00', 263, 2);
    let sum = 0;
    for (const byte of b) sum += byte;
    b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    return b;
}

function tarballOf(entries: { name: string; content?: string; dir?: boolean; mode?: number }[]): Buffer {
    const parts: Buffer[] = [];
    for (const entry of entries) {
        const content = Buffer.from(entry.content ?? '', 'utf8');
        parts.push(headerOf(entry.name, entry.dir === true ? 0 : content.length, entry.mode ?? 0o644, entry.dir === true ? '5' : '0'));
        if (entry.dir !== true && content.length > 0) {
            parts.push(content);
            const pad = (512 - (content.length % 512)) % 512;
            if (pad > 0) parts.push(Buffer.alloc(pad));
        }
    }
    parts.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(parts));
}

const CONTENT_ENTRIES = [
    { name: 'package/package.json', content: JSON.stringify({ name: '@diy-agent/app-diy', version: '0.1.3' }) },
    { name: 'package/build/prod/server/index.mjs', content: 'console.log("server");' },
    { name: 'package/build/prod/web/index.html', content: '<html></html>' },
    { name: 'package/bin/diy.mjs', content: '#!/usr/bin/env node', mode: 0o755 },
];

function fakeFetch(bytes: Buffer): typeof fetch {
    return (async () => new Response(new Uint8Array(bytes), { status: 200 })) as unknown as typeof fetch;
}

describe('extractTarGz', () => {
    it('解 npm tarball：去掉 package/ 前缀，写出文件并保留可执行位', async () => {
        const dest = tmp();
        await extractTarGz(tarballOf(CONTENT_ENTRIES), dest);
        expect(readFileSync(join(dest, 'build/prod/server/index.mjs'), 'utf8')).toBe('console.log("server");');
        expect(readFileSync(join(dest, 'package.json'), 'utf8')).toContain('0.1.3');
        expect(existsSync(join(dest, 'bin/diy.mjs'))).toBe(true);
    });

    it('越界路径（../）跳过，不写到 dest 外面', async () => {
        const root = tmp();
        const dest = join(root, 'dest');
        mkdirSync(dest, { recursive: true });
        await extractTarGz(
            tarballOf([
                { name: 'package/../../escape.txt', content: 'evil' },
                { name: 'package/ok.txt', content: 'ok' },
            ]),
            dest,
        );
        expect(existsSync(join(root, 'escape.txt'))).toBe(false);
        expect(readFileSync(join(dest, 'ok.txt'), 'utf8')).toBe('ok');
    });
});

describe('verifyIntegrity', () => {
    it('sha512 SRI 对得上通过、对不上抛错', () => {
        const data = Buffer.from('hello');
        const sha = createHash('sha512').update(data).digest('base64');
        expect(() => verifyIntegrity(data, `sha512-${sha}`)).not.toThrow();
        expect(() => verifyIntegrity(data, 'sha512-wrong')).toThrow(/校验不通过/);
    });
});

describe('installContentVersion / resolveContent', () => {
    it('装到 <home>/runtime/app-<ver>、切指针、拷入 bundled node_modules，并能被 resolveContent 读到', async () => {
        const home = tmp();
        const bundled = tmp();
        writeFileSync(join(bundled, 'package.json'), JSON.stringify({ name: '@diy-agent/app-diy', version: '0.1.2' }));
        mkdirSync(join(bundled, 'node_modules/tinypool'), { recursive: true });
        writeFileSync(join(bundled, 'node_modules/tinypool/package.json'), '{"name":"tinypool"}');

        const bytes = tarballOf(CONTENT_ENTRIES);
        const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
        const installed = await installContentVersion({
            home,
            version: '0.1.3',
            tarballUrl: 'https://x/app-diy-0.1.3.tgz',
            integrity,
            bundledContentDir: bundled,
            fetch: fakeFetch(bytes),
        });

        expect(installed).toEqual({ dir: contentDirOf(home, '0.1.3'), version: '0.1.3', source: 'runtime' });
        expect(existsSync(join(installed.dir, 'build/prod/server/index.mjs'))).toBe(true);
        expect(existsSync(join(installed.dir, 'node_modules/tinypool/package.json'))).toBe(true);
        const pointer = JSON.parse(readFileSync(join(runtimeRootOf(home), 'current.json'), 'utf8')) as {
            version: string;
            dir: string;
        };
        expect(pointer).toEqual({ version: '0.1.3', dir: 'app-0.1.3' });

        const resolved = await resolveContent(home, bundled);
        expect(resolved.source).toBe('runtime');
        expect(resolved.version).toBe('0.1.3');
        expect(resolved.dir).toBe(installed.dir);
    });

    it('没有 runtime / 指针坏了 → 回退内嵌快照', async () => {
        const home = tmp();
        const bundled = tmp();
        writeFileSync(join(bundled, 'package.json'), JSON.stringify({ name: '@diy-agent/app-diy', version: '0.1.2' }));
        expect(await resolveContent(home, bundled)).toEqual({ dir: bundled, version: '0.1.2', source: 'bundled' });

        // 指针指了不存在的目录 → 仍然回退
        mkdirSync(runtimeRootOf(home), { recursive: true });
        writeFileSync(join(runtimeRootOf(home), 'current.json'), JSON.stringify({ version: '9.9.9', dir: 'app-9.9.9' }));
        expect((await resolveContent(home, bundled)).source).toBe('bundled');
    });

    it('包残缺（缺 web/index.html）→ 不切指针、不留暂存目录', async () => {
        const home = tmp();
        const bundled = tmp();
        writeFileSync(join(bundled, 'package.json'), JSON.stringify({ name: '@diy-agent/app-diy', version: '0.1.2' }));
        const bad = tarballOf([
            { name: 'package/package.json', content: '{"version":"0.1.4"}' },
            { name: 'package/build/prod/server/index.mjs', content: 'x' },
        ]);
        await expect(
            installContentVersion({
                home,
                version: '0.1.4',
                tarballUrl: 'https://x/app-diy-0.1.4.tgz',
                bundledContentDir: bundled,
                fetch: fakeFetch(bad),
            }),
        ).rejects.toThrow(/内容包不完整/);
        expect(existsSync(join(runtimeRootOf(home), 'current.json'))).toBe(false);
        expect((await resolveContent(home, bundled)).source).toBe('bundled');
    });
});
