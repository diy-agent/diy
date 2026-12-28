// local-guard.test.ts —— 本机 HTTP / WS 服务的访问校验与安全响应头（批 13 / u48）。
//
// 锁住判据本身：
//   · Host 必须在 {127.0.0.1, localhost, [::1]} 且端口等于连接的实际端口（取 socket.localPort）；
//   · 有 Origin 时必须等于 http://{同一个 Host}，没有 Origin 放行；
//   · 安全头（nosniff / X-Frame-Options / CSP）；
//   · /api/open-directory 的路径范围闸（isPathInside / isPathWithinRoots）。

import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';

import { afterEach, describe, expect, it } from 'vitest';

import {
    LOCAL_CSP,
    checkLocalRequest,
    isPathInside,
    isPathWithinRoots,
} from '../src/local-guard';

function fakeReq(headers: Record<string, string | undefined>, localPort = 5192): Pick<IncomingMessage, 'headers' | 'socket'> {
    const plain: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
        if (value !== undefined) plain[key] = value;
    }
    return { headers: plain, socket: { localPort } as IncomingMessage['socket'] };
}

let tempRoot = '';
afterEach(() => {
    if (tempRoot !== '') {
        rmSync(tempRoot, { recursive: true, force: true });
        tempRoot = '';
    }
});

describe('checkLocalRequest：Host / Origin 白名单', () => {
    it('127.0.0.1:<端口>、localhost:<端口>、[::1]:<端口> 都放行；端口必须等于实际监听端口', () => {
        expect(checkLocalRequest(fakeReq({ host: '127.0.0.1:5192' }))).toEqual({ ok: true });
        expect(checkLocalRequest(fakeReq({ host: 'localhost:5192' }))).toEqual({ ok: true });
        expect(checkLocalRequest(fakeReq({ host: '[::1]:5192' }))).toEqual({ ok: true });
        expect(checkLocalRequest(fakeReq({ host: 'LOCALHOST:5192' }))).toEqual({ ok: true });

        const wrongPort = checkLocalRequest(fakeReq({ host: '127.0.0.1:5193' }));
        expect(wrongPort.ok).toBe(false);
        const missingPort = checkLocalRequest(fakeReq({ host: '127.0.0.1' }));
        expect(missingPort.ok).toBe(false);
    });

    it('非本机 Host（DNS rebinding / 局域网地址）一律拒绝', () => {
        for (const host of ['evil.com', 'evil.com:5192', '192.168.1.10:5192', '0.0.0.0:5192', '']) {
            expect(checkLocalRequest(fakeReq({ host })).ok).toBe(false);
        }
    });

    it('有 Origin 时必须同源（http://{同一个 Host}），否则 403；无 Origin 放行（CLI / Node fetch）', () => {
        expect(checkLocalRequest(fakeReq({ host: '127.0.0.1:5192', origin: 'http://127.0.0.1:5192' }))).toEqual({ ok: true });
        expect(checkLocalRequest(fakeReq({ host: 'localhost:5192', origin: 'http://localhost:5192' }))).toEqual({ ok: true });
        expect(checkLocalRequest(fakeReq({ host: '127.0.0.1:5192', origin: 'http://evil.com' }))).toEqual({
            ok: false,
            reason: 'Origin 不是本实例同源地址',
        });
        expect(checkLocalRequest(fakeReq({ host: '127.0.0.1:5192', origin: 'https://127.0.0.1:5192' }))).toEqual({
            ok: false,
            reason: 'Origin 不是本实例同源地址',
        });
        expect(checkLocalRequest(fakeReq({ host: '127.0.0.1:5192' }))).toEqual({ ok: true });
    });

    it('缺少 Host 头直接拒绝', () => {
        expect(checkLocalRequest(fakeReq({}))).toEqual({ ok: false, reason: '缺少 Host 头' });
    });

    it('CSP 必带 frame-ancestors none / base-uri none / object-src none，并放行本机 ws', () => {
        expect(LOCAL_CSP).toContain("frame-ancestors 'none'");
        expect(LOCAL_CSP).toContain("base-uri 'none'");
        expect(LOCAL_CSP).toContain("object-src 'none'");
        expect(LOCAL_CSP).toContain('ws://127.0.0.1:*');
        expect(LOCAL_CSP).toContain('ws://localhost:*');
    });
});

describe('isPathInside / isPathWithinRoots：/api/open-directory 的路径范围闸', () => {
    it('根内（含根自己）为真；前缀相同但不同目录、以及 .. 越界为假', () => {
        expect(isPathInside('/a', '/a')).toBe(true);
        expect(isPathInside('/a', '/a/b')).toBe(true);
        expect(isPathInside('/a', '/a/b/../c')).toBe(true);
        expect(isPathInside('/a', '/ab')).toBe(false);
        expect(isPathInside('/a', '/a/../b')).toBe(false);
        expect(isPathInside('/a', '/b')).toBe(false);
    });

    it('按字面路径判；根内的软链指向根外时也拒绝', async () => {
        tempRoot = mkdtempSync(join(tmpdir(), 'diy-local-guard-'));
        const allowed = join(tempRoot, 'allowed');
        const outside = join(tempRoot, 'outside');
        mkdirSync(join(allowed, 'skills', 'demo'), { recursive: true });
        mkdirSync(outside, { recursive: true });
        writeFileSync(join(allowed, 'skills', 'demo', 'SKILL.md'), '# demo\n');
        writeFileSync(join(outside, 'secret.txt'), 'secret\n');
        symlinkSync(outside, join(allowed, 'escape'));

        const roots = [allowed];
        expect(await isPathWithinRoots(join(allowed, 'skills', 'demo', 'SKILL.md'), roots)).toBe(true);
        expect(await isPathWithinRoots(outside, roots)).toBe(false);
        expect(await isPathWithinRoots(join(allowed, 'escape', 'secret.txt'), roots)).toBe(false);
        // 不存在的路径只做字面判定（交给 openDirectoryOf 报「路径不存在」）
        expect(await isPathWithinRoots(join(allowed, 'not-yet', 'a.md'), roots)).toBe(true);
        expect(await isPathWithinRoots(join(tempRoot, 'other'), roots)).toBe(false);
    });
});
