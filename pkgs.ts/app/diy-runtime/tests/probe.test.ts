// probe.test.ts —— 实时探测：有界端口扫描 + `/api/info` 身份校验（u57）。
//
// 判据（2026-12-28）：残存记录（app.port / 注册表）只当候选端口线索；身份一律认 `/api/info`
// 自报的 home。这里用注入的 fetchInfo 造端口回包，不碰真网络。

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { DiyConfig } from '../src/config';
import type { DiyAppInfo } from '../src/info';
import {
    findHomeInstances,
    probeMine,
    scanDiyInstances,
    scanPortsOf,
    type ScanDiyInstancesOptions,
} from '../src/probe';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'diy-probe-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function infoOf(pid: number, port: number, home: string): DiyAppInfo {
    return {
        app: 'diy',
        pid,
        port,
        home,
        env: 'production',
        variant: 'prod',
        launch: 'prod',
        name: null,
        tools: 'shell',
    };
}

/** 注入的 fetchInfo：给定端口→回包表；其它端口抛错（= 不是 diy / 没人） */
function fetcherOf(table: Record<number, DiyAppInfo>): NonNullable<ScanDiyInstancesOptions['fetchInfo']> {
    return async (port) => {
        const hit = table[port];
        if (hit === undefined) throw new Error('not diy');
        return hit;
    };
}

describe('scanPortsOf / scanDiyInstances', () => {
    it('合并 ports 与 range，去重排序；非法端口丢掉', () => {
        expect(scanPortsOf({ ports: [5192, 0, 70000, 5192], range: { from: 5190, to: 5192 } })).toEqual([
            5190, 5191, 5192,
        ]);
        expect(scanPortsOf({ ports: [6000], range: null })).toEqual([6000]);
        expect(scanPortsOf({ range: null })).toEqual([]);
    });

    it('只认 /api/info 自报 app=diy 的端口（别的端口 / 超时 / 非 diy 都忽略）', async () => {
        const home = '/tmp/h';
        const found = await scanDiyInstances({
            ports: [5192, 5300, 5301],
            range: null,
            fetchInfo: fetcherOf({ 5192: infoOf(100, 5192, home), 5301: infoOf(101, 5301, '/tmp/other') }),
        });
        expect(found.map((item) => item.pid)).toEqual([100, 101]);
    });

    it('总预算到点返回已收到结果（不无限等）', async () => {
        const home = '/tmp/h';
        const slow: NonNullable<ScanDiyInstancesOptions['fetchInfo']> = async (port) => {
            await new Promise((done) => setTimeout(done, 50));
            if (port === 5192) return infoOf(100, 5192, home);
            throw new Error('not diy');
        };
        const found = await scanDiyInstances({ ports: [5192, 5200, 5201, 5202], range: null, budgetMs: 30, fetchInfo: slow });
        expect(found.map((item) => item.pid)).toEqual([100]);
    });
});

describe('findHomeInstances', () => {
    it('读 home 的 app.port 当线索、按 /api/info 自报 home 过滤（别的 home 不算）', async () => {
        const root = tmp();
        const homeA = join(root, '.diy');
        const homeB = join(root, '.diy2');
        mkdirSync(homeA, { recursive: true });
        mkdirSync(homeB, { recursive: true });
        writeFileSync(join(homeA, 'app.port'), '5301\n');
        writeFileSync(join(homeB, 'app.port'), '5302\n');
        const table = {
            5301: infoOf(11, 5301, homeA),
            5302: infoOf(22, 5302, homeB),
        };
        const found = await findHomeInstances([homeB], {
            portFiles: true,
            scan: false,
            fetchInfo: fetcherOf(table),
        });
        expect(found.map((item) => item.pid)).toEqual([22]);
    });

    it('记录缺失也能靠扫描区间找到（身份仍来自 /api/info）', async () => {
        const root = tmp();
        const home = join(root, '.diy2');
        mkdirSync(home, { recursive: true });
        const found = await findHomeInstances([home], {
            scan: true,
            range: { from: 5200, to: 5202 },
            portFiles: false,
            fetchInfo: fetcherOf({ 5201: infoOf(77, 5201, home) }),
        });
        expect(found.map((item) => item.pid)).toEqual([77]);
    });
});

describe('probeMine', () => {
    function configOf(home: string, port: number, portFile: string): DiyConfig {
        return { home, port, portFile } as unknown as DiyConfig;
    }

    it('记录文件缺失时 + scan=true → 扫出同 home 活实例；scan=false（轮询热路径）不扫', async () => {
        const root = tmp();
        const home = join(root, '.diy');
        mkdirSync(home, { recursive: true });
        const cfg = configOf(home, 0, join(home, 'app.port'));
        const fetchInfo = fetcherOf({ 5210: infoOf(33, 5210, home) });

        expect(await probeMine(cfg, { scan: false, fetchInfo })).toBeNull();
        const found = await probeMine(cfg, {
            scan: true,
            range: { from: 5210, to: 5210 },
            fetchInfo,
        });
        expect(found).toEqual({ pid: 33, port: 5210, home });
    });

    it('端口上是别的 home 的实例 → 不算 mine', async () => {
        const root = tmp();
        const home = join(root, '.diy');
        mkdirSync(home, { recursive: true });
        writeFileSync(join(home, 'app.port'), '5211\n');
        const cfg = configOf(home, 5211, join(home, 'app.port'));
        const fetchInfo = fetcherOf({ 5211: infoOf(44, 5211, join(root, 'elsewhere')) });
        expect(await probeMine(cfg, { scan: false, fetchInfo })).toBeNull();
    });
});
