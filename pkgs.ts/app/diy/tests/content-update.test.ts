// content-update 的单测：tar.gz 解包边界 / integrity 校验（fail closed） / 版本目录与指针切换 / 回退内嵌快照。

import { createHash } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';

import {
    contentDirOf,
    contentUpdateFailureMessage,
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

// ── 测试用的最小 ustar 打包器 ───────────────────────────────────────────────

function headerOf(name: string, size: number, mode: number, type: string, linkname = ''): Buffer {
    const b = Buffer.alloc(512);
    b.write(name, 0, 100, 'utf8');
    b.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8);
    b.write('0000000\0', 108, 8);
    b.write('0000000\0', 116, 8);
    b.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
    b.write('00000000000\0', 136, 12);
    b.write('        ', 148, 8);
    b.write(type, 156, 1);
    b.write(linkname, 157, 100, 'utf8');
    b.write('ustar\0', 257, 6);
    b.write('00', 263, 2);
    let sum = 0;
    for (const byte of b) sum += byte;
    b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    return b;
}

interface TarEntry {
    name: string;
    content?: string;
    dir?: boolean;
    mode?: number;
    type?: string;
    linkname?: string;
    /** header 里声明的 size（缺省 = content 的字节数；测试 pax size 时用） */
    headerSize?: number;
}

function tarBytesOf(entries: TarEntry[]): Buffer {
    const parts: Buffer[] = [];
    for (const entry of entries) {
        const type = entry.type ?? (entry.dir === true ? '5' : '0');
        const content = Buffer.from(entry.content ?? '', 'utf8');
        const size = entry.headerSize ?? content.length;
        parts.push(
            headerOf(entry.name, size, entry.mode ?? (entry.dir === true ? 0o755 : 0o644), type, entry.linkname ?? ''),
        );
        if (content.length > 0) {
            parts.push(content);
            const pad = (512 - (content.length % 512)) % 512;
            if (pad > 0) parts.push(Buffer.alloc(pad));
        }
    }
    parts.push(Buffer.alloc(1024));
    return Buffer.concat(parts);
}

function tarballOf(entries: TarEntry[]): Buffer {
    return gzipSync(tarBytesOf(entries));
}

/** pax 扩展头记录：`<len> <key>=<value>\n`（len 是整条记录的字节数） */
function paxData(fields: Record<string, string>): string {
    return Object.entries(fields)
        .map(([key, value]) => {
            const rest = ` ${key}=${value}\n`;
            let len = rest.length + 1;
            while (String(len).length + rest.length !== len) len = String(len).length + rest.length;
            return `${String(len)}${rest}`;
        })
        .join('');
}

const CONTENT_ENTRIES: TarEntry[] = [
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

    it('权限只留属主：setuid/setgid/sticky 与组/其它位全去掉，保留属主可执行位（0755 → 0700）', async () => {
        const dest = tmp();
        await extractTarGz(tarballOf([{ name: 'package/tool', content: '#!/bin/sh\n', mode: 0o4755 }]), dest);
        await extractTarGz(tarballOf([{ name: 'package/plain.txt', content: 'x', mode: 0o644 }]), dest);
        if (process.platform !== 'win32') {
            expect(statSync(join(dest, 'tool')).mode & 0o7777).toBe(0o700);
            expect(statSync(join(dest, 'plain.txt')).mode & 0o7777).toBe(0o600);
        }
    });

    it('tar 头没写 mode 的文件也写成 0600（不靠 umask）', async () => {
        const dest = tmp();
        await extractTarGz(tarballOf([{ name: 'package/a.txt', content: 'a' }]), dest);
        if (process.platform !== 'win32') {
            expect(statSync(join(dest, 'a.txt')).mode & 0o777).toBe(0o600);
        }
    });

    it('symlink 条目 → 拒绝整包（即便 linkname 指到 dest 外）', async () => {
        const dest = tmp();
        await expect(
            extractTarGz(
                tarballOf([
                    { name: 'package/link', type: '2', linkname: '../../../etc/passwd' },
                    { name: 'package/after.txt', content: 'should not matter' },
                ]),
                dest,
            ),
        ).rejects.toThrow(/symlink/);
        expect(existsSync(join(dest, 'after.txt'))).toBe(false);
    });

    it('hardlink 条目 → 拒绝整包', async () => {
        const dest = tmp();
        await expect(
            extractTarGz(
                tarballOf([
                    { name: 'package/a.txt', content: 'a' },
                    { name: 'package/b.txt', type: '1', linkname: 'package/a.txt' },
                ]),
                dest,
            ),
        ).rejects.toThrow(/hardlink/);
    });

    it('其他特殊类型（fifo 6 / char 3 / block 4）→ 拒绝', async () => {
        for (const type of ['3', '4', '6']) {
            const dest = tmp();
            await expect(extractTarGz(tarballOf([{ name: 'package/special', type }]), dest)).rejects.toThrow(
                /不支持的 tar 条目类型/,
            );
        }
    });

    it('pax global header 不污染后续条目的 path', async () => {
        const dest = tmp();
        await extractTarGz(
            tarballOf([
                {
                    name: 'pax_global_header',
                    type: 'g',
                    content: paxData({ path: 'package/evil.txt' }),
                },
                { name: 'package/real.txt', content: 'real' },
            ]),
            dest,
        );
        expect(readFileSync(join(dest, 'real.txt'), 'utf8')).toBe('real');
        expect(existsSync(join(dest, 'evil.txt'))).toBe(false);
    });

    it('pax 本条目 path / size 生效，且只作用于紧随其后的一个条目', async () => {
        const dest = tmp();
        await extractTarGz(
            tarballOf([
                {
                    name: 'pax_header',
                    type: 'x',
                    content: paxData({ path: 'package/renamed.txt', size: '5' }),
                },
                { name: 'package/ignored.bin', headerSize: 0, content: 'hello' },
                { name: 'package/next.txt', content: 'next' },
            ]),
            dest,
        );
        expect(readFileSync(join(dest, 'renamed.txt'), 'utf8')).toBe('hello');
        expect(existsSync(join(dest, 'ignored.bin'))).toBe(false);
        expect(readFileSync(join(dest, 'next.txt'), 'utf8')).toBe('next');
    });

    it('重复条目 → 拒绝整包', async () => {
        const dest = tmp();
        await expect(
            extractTarGz(
                tarballOf([
                    { name: 'package/dup.txt', content: '1' },
                    { name: 'package/dup.txt', content: '2' },
                ]),
                dest,
            ),
        ).rejects.toThrow(/重复条目/);
    });

    it('截断 tar → 拒绝（数据未完 / 末块 padding 被截掉）', async () => {
        const dest = tmp();
        const raw = tarBytesOf([{ name: 'package/a.txt', content: 'x'.repeat(100) }]);
        const cut = gzipSync(raw.subarray(0, 512 + 10));
        await expect(extractTarGz(cut, dest)).rejects.toThrow(/截断/);
        // 数据完整但最后一块 512 padding 缺了一截
        const cutPadding = gzipSync(raw.subarray(0, 512 + 512 - 10));
        await expect(extractTarGz(cutPadding, dest)).rejects.toThrow(/padding 不完整/);
    });

    it('头校验和不符 → 拒绝', async () => {
        const dest = tmp();
        const raw = tarBytesOf([{ name: 'package/a.txt', content: 'a' }]);
        raw[0] = (raw[0] ?? 0) ^ 0x01;
        await expect(extractTarGz(gzipSync(raw), dest)).rejects.toThrow(/校验和不匹配/);
    });

    it('超长路径（>1024 字节）→ 拒绝', async () => {
        const dest = tmp();
        const longPath = `package/${'a'.repeat(1100)}`;
        await expect(
            extractTarGz(
                tarballOf([
                    { name: 'pax_header', type: 'x', content: paxData({ path: longPath }) },
                    { name: 'package/x.txt', content: 'x' },
                ]),
                dest,
            ),
        ).rejects.toThrow(/路径过长/);
    });

    it('超过条目数 / 单文件大小 / 解压总量上限 → 拒绝（tar bomb 边界）', async () => {
        const dest = tmp();
        await expect(
            extractTarGz(
                tarballOf([
                    { name: 'package/a.txt', content: 'a' },
                    { name: 'package/b.txt', content: 'b' },
                ]),
                dest,
                { maxEntries: 1 },
            ),
        ).rejects.toThrow(/条目数超过上限/);
        await expect(
            extractTarGz(tarballOf([{ name: 'package/a.txt', content: 'x'.repeat(20) }]), dest, {
                maxFileBytes: 10,
            }),
        ).rejects.toThrow(/单文件超过上限/);
        await expect(
            extractTarGz(tarballOf([{ name: 'package/a.txt', content: 'x'.repeat(20) }]), dest, {
                maxTotalBytes: 50,
            }),
        ).rejects.toThrow(/超过上限|tar bomb/);
    });
});

describe('verifyIntegrity', () => {
    it('sha512 / sha256 SRI 对得上通过、对不上抛错', () => {
        const data = Buffer.from('hello');
        const sha512 = createHash('sha512').update(data).digest('base64');
        const sha256 = createHash('sha256').update(data).digest('base64');
        expect(() => verifyIntegrity(data, `sha512-${sha512}`)).not.toThrow();
        expect(() => verifyIntegrity(data, `sha256-${sha256}`)).not.toThrow();
        expect(() => verifyIntegrity(data, 'sha512-wrong')).toThrow(/校验不通过/);
    });

    it('sha1 / 未知算法 / 格式不认识 → 拒绝', () => {
        const data = Buffer.from('hello');
        const sha1 = createHash('sha1').update(data).digest('base64');
        expect(() => verifyIntegrity(data, `sha1-${sha1}`)).toThrow(/算法不支持：sha1/);
        expect(() => verifyIntegrity(data, 'md5-abc')).toThrow(/格式不认识/);
        expect(() => verifyIntegrity(data, 'garbage')).toThrow(/格式不认识/);
        expect(() => verifyIntegrity(data, '')).toThrow(/格式不认识/);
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
        if (process.platform !== 'win32') {
            expect(statSync(join(runtimeRootOf(home), 'current.json')).mode & 0o777).toBe(0o600);
        }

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

        mkdirSync(runtimeRootOf(home), { recursive: true });
        writeFileSync(
            join(runtimeRootOf(home), 'current.json'),
            JSON.stringify({ version: '9.9.9', dir: 'app-9.9.9' }),
        );
        expect((await resolveContent(home, bundled)).source).toBe('bundled');
    });

    it('没有 integrity（或格式不认识）→ 拒绝安装：不下载、不建目录、不切指针', async () => {
        const home = tmp();
        const bundled = tmp();
        const bytes = tarballOf(CONTENT_ENTRIES);
        let fetched = false;
        const fetchImpl = (async () => {
            fetched = true;
            return new Response(new Uint8Array(bytes), { status: 200 });
        }) as unknown as typeof fetch;
        await expect(
            installContentVersion({
                home,
                version: '0.1.4',
                tarballUrl: 'https://x/a.tgz',
                bundledContentDir: bundled,
                fetch: fetchImpl,
            } as unknown as Parameters<typeof installContentVersion>[0]),
        ).rejects.toThrow(/缺少可用的 integrity/);
        expect(fetched).toBe(false);
        expect(existsSync(runtimeRootOf(home))).toBe(false);
    });

    it('integrity 不匹配 → 拒绝安装、不留暂存目录、不切指针', async () => {
        const home = tmp();
        const bundled = tmp();
        const bytes = tarballOf(CONTENT_ENTRIES);
        const wrong = `sha512-${createHash('sha512').update('other').digest('base64')}`;
        await expect(
            installContentVersion({
                home,
                version: '0.1.3',
                tarballUrl: 'https://x/app-diy-0.1.3.tgz',
                integrity: wrong,
                bundledContentDir: bundled,
                fetch: fakeFetch(bytes),
            }),
        ).rejects.toThrow(/校验不通过/);
        expect(existsSync(join(runtimeRootOf(home), 'current.json'))).toBe(false);
        expect(readdirSync(runtimeRootOf(home)).filter((name) => name.startsWith('.staging-'))).toEqual([]);
    });

    it('包残缺（缺 web/index.html）→ 不切指针、不留暂存目录', async () => {
        const home = tmp();
        const bundled = tmp();
        writeFileSync(join(bundled, 'package.json'), JSON.stringify({ name: '@diy-agent/app-diy', version: '0.1.2' }));
        const bad = tarballOf([
            { name: 'package/package.json', content: '{"version":"0.1.4"}' },
            { name: 'package/build/prod/server/index.mjs', content: 'x' },
        ]);
        const integrity = `sha512-${createHash('sha512').update(bad).digest('base64')}`;
        await expect(
            installContentVersion({
                home,
                version: '0.1.4',
                tarballUrl: 'https://x/app-diy-0.1.4.tgz',
                integrity,
                bundledContentDir: bundled,
                fetch: fakeFetch(bad),
            }),
        ).rejects.toThrow(/内容包不完整/);
        expect(existsSync(join(runtimeRootOf(home), 'current.json'))).toBe(false);
        expect((await resolveContent(home, bundled)).source).toBe('bundled');
        expect(readdirSync(runtimeRootOf(home)).filter((name) => name.startsWith('.staging-'))).toEqual([]);
    });
});

describe('contentUpdateFailureMessage', () => {
    it('回滚成功与旧内容也起不来两种情况说清（中文可读）', () => {
        const ok = contentUpdateFailureMessage({
            nextVersion: '0.1.4',
            beforeVersion: '0.1.3',
            newError: '新内容启动失败',
        });
        expect(ok).toContain('0.1.4');
        expect(ok).toContain('0.1.3');
        expect(ok).toContain('并恢复服务');

        const failed = contentUpdateFailureMessage({
            nextVersion: '0.1.4',
            beforeVersion: '0.1.3',
            newError: '新内容启动失败',
            oldError: '数据库比当前内容版本新',
        });
        expect(failed).toContain('旧内容也无法启动');
        expect(failed).toContain('数据库比当前内容版本新');
    });
});
