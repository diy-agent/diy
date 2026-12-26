// tests/page-api.test.ts —— 页面助手调用面（批 5 / api.page.*）：RPC 接线 / 开关 / 会话门控。
//
// 这里只验「接线与门控」：
//   · WS RPC 的 diy2.page.* 走同一个 pageBridge（模拟浏览器 poll/reply 长轮询）；
//   · page.eval 的开关在页面（自报 eval 能力）：没报→快速报「开关未开启」，报了才发命令（带 timeoutMs / maxResultChars）；
//   · api.page.* 与 apiHelp 只对页面助手会话暴露（普通 bot 看不到 page 域）。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import type { ApiHelpItem } from '@diy-agent/code-runtime';
import { afterEach, describe, expect, it } from 'vitest';

import { botApiHelpOf, botScopedApi, createDiy2App, type Diy2App } from '../server/app';
import { resolveConfig } from '@diy-agent/diy2-runtime';

const moduleDir = join(import.meta.dirname, '..');

interface Harness {
    home: string;
    app: Diy2App;
    server: Server;
    base: string;
    binding: ChannelClientBinding;
    transport: WsTransport;
}

const open: Harness[] = [];

async function boot(): Promise<Harness> {
    const home = mkdtempSync(join(tmpdir(), 'diy2-page-api-'));
    const app = await createDiy2App({
        config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home } }),
        webDir: null,
    });
    const server = createServer(app.handle);
    server.on('upgrade', (req, socket, head) => {
        app.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没有端口');
    const base = `http://127.0.0.1:${String(address.port)}`;
    const transport = new WsTransport(await connectWs(`ws://127.0.0.1:${String(address.port)}/rpc`, { timeoutMs: 2000 }));
    const binding = new ChannelClientBinding(transport);
    const harness = { home, app, server, base, binding, transport };
    open.push(harness);
    return harness;
}

afterEach(async () => {
    for (const harness of open.splice(0)) {
        harness.transport.close();
        harness.app.close();
        harness.server.closeAllConnections();
        await new Promise<void>((resolve) => harness.server.close(() => resolve()));
        rmSync(harness.home, { recursive: true, force: true });
    }
});

const PAGE_CAPS = 'snapshot,guide,act,cap,eval';

/** 模拟页面桥：先发起 poll，再让调用方 invoke（命令会排队等这条 poll 领走） */
async function pageReply(
    h: Harness,
    rpc: Promise<unknown>,
    reply: (method: string, params: Record<string, unknown>) => unknown,
): Promise<unknown> {
    const polled = await fetch(`${h.base}/api/page/poll?timeoutMs=3000&caps=${PAGE_CAPS}&tabId=t1&visible=1`);
    expect(polled.status).toBe(200);
    const command = (await polled.json()) as { requestId: string; method: string; params: Record<string, unknown> };
    const result = await reply(command.method, command.params);
    const posted = await fetch(`${h.base}/api/page/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: command.requestId, result }),
    });
    expect(posted.status).toBe(200);
    return rpc;
}

describe('page.* RPC（批 5）', () => {
    it('同一个页面桥：snapshot / guide / act / capabilities / callCapability 都能从 RPC 调通', async () => {
        const h = await boot();
        const snapshot = await pageReply(
            h,
            h.binding.invoke<unknown, { snapshot: string }>('diy2.page.snapshot', { input: {} }),
            (method) => {
                expect(method).toBe('a11y.snapshot');
                return '- button "保存" [ref=e1]';
            },
        );
        expect(snapshot).toEqual({ snapshot: '- button "保存" [ref=e1]' });

        const guide = await pageReply(
            h,
            h.binding.invoke('diy2.page.guide', { input: { text: '保存', note: '点这里' } }),
            (method, params) => {
                expect(method).toBe('page.guide');
                expect(params).toEqual({ text: '保存', note: '点这里' });
                return { found: true, matched: '保存' };
            },
        );
        expect(guide).toEqual({ found: true, matched: '保存' });

        const act = await pageReply(
            h,
            h.binding.invoke('diy2.page.act', {
                input: { action: 'click', target: { role: 'button', name: '保存' } },
            }),
            (method, params) => {
                expect(method).toBe('page.act');
                expect(params).toEqual({ action: 'click', target: { role: 'button', name: '保存' } });
                return { ok: true, status: 'found', matched: 'button 「保存」' };
            },
        );
        expect(act).toEqual({ ok: true, status: 'found', matched: 'button 「保存」' });

        const caps = await pageReply(
            h,
            h.binding.invoke('diy2.page.capabilities', { input: {} }),
            (method) => {
                expect(method).toBe('cap.list');
                return [
                    {
                        name: 'diy2.where-am-i',
                        description: '读当前地址',
                        annotations: { readOnlyHint: true },
                        needsConfirm: false,
                    },
                ];
            },
        );
        expect(caps).toEqual({
            capabilities: [
                {
                    name: 'diy2.where-am-i',
                    description: '读当前地址',
                    needsConfirm: false,
                    annotations: { readOnlyHint: true },
                },
            ],
        });

        const called = await pageReply(
            h,
            h.binding.invoke('diy2.page.callCapability', { input: { name: 'diy2.where-am-i' } }),
            (method, params) => {
                expect(method).toBe('cap.call');
                expect(params).toEqual({ name: 'diy2.where-am-i' });
                return { status: 'ok', name: 'diy2.where-am-i', result: { path: '/x' } };
            },
        );
        expect(called).toEqual({ status: 'ok', name: 'diy2.where-am-i', result: { path: '/x' } });
    });

    it('page.eval：页面开关关（caps 没报 eval）→ 快速报开关未开启；报了才发命令（带 code / timeoutMs / maxResultChars）', async () => {
        const h = await boot();
        // 模拟页面开关关：最近一次可见 poll 的 caps 不含 eval（等它超时 204，只为把 caps 置上）
        const offPoll = await fetch(
            `${h.base}/api/page/poll?timeoutMs=20&caps=snapshot,guide,act,cap&tabId=t1&visible=1`,
        );
        expect(offPoll.status).toBe(204);
        const startedAt = Date.now();
        await expect(h.binding.invoke('diy2.page.eval', { input: { code: 'return 1' } })).rejects.toThrow(
            /page\.eval 开关未开启/,
        );
        expect(Date.now() - startedAt).toBeLessThan(500);

        // 模拟页面开了开关：先让最近可见 poll 报上 eval（等 20ms 超时 204，只为把 caps 置成含 eval）
        const onPrime = await fetch(
            `${h.base}/api/page/poll?timeoutMs=20&caps=${PAGE_CAPS}&tabId=t1&visible=1`,
        );
        expect(onPrime.status).toBe(204);

        const result = await pageReply(
            h,
            h.binding.invoke('diy2.page.eval', { input: { code: 'return 1 + 1', timeoutMs: 2000 } }),
            (method, params) => {
                expect(method).toBe('page.eval');
                expect(params).toEqual({ code: 'return 1 + 1', timeoutMs: 2000, maxResultChars: 16_000 });
                return { ok: true, value: 2, durationMs: 7, logs: ['[log] hi'] };
            },
        );
        expect(result).toEqual({ ok: true, value: 2, durationMs: 7, logs: ['[log] hi'] });
    }, 15_000);

    it('GET /api/page/status：诊断口能看到标签页 visible/focused/caps 与活跃页（批 8）', async () => {
        const h = await boot();
        const poll = fetch(`${h.base}/api/page/poll?timeoutMs=200&caps=${PAGE_CAPS}&tabId=t1&visible=1&focused=1`);
        await new Promise((resolve) => setTimeout(resolve, 30));
        const status = (await (await fetch(`${h.base}/api/page/status`)).json()) as {
            activeTabId?: string;
            tabs: Array<{ tabId: string; visible: boolean; focused: boolean; caps: string[]; waitingPoll: boolean }>;
            waitingPolls: number;
        };
        expect(status.activeTabId).toBe('t1');
        expect(status.tabs).toHaveLength(1);
        expect(status.tabs[0]).toMatchObject({ tabId: 't1', visible: true, focused: true, waitingPoll: true });
        expect(status.tabs[0]?.caps).toContain('eval');
        expect(status.waitingPolls).toBe(1);
        expect((await poll).status).toBe(204);
    });

    it('会话门控：api.page 与 apiHelp 的 page.* 只对页面助手会话暴露', () => {
        const baseApi = { page: { snapshot: () => 'x' }, chat: { send: async () => 'sent' } };
        const plain = botScopedApi(baseApi, 'bot-1', false) as { page?: unknown };
        expect(plain.page).toBeUndefined();
        const assistant = botScopedApi(baseApi, 'bot-2', true) as { page?: unknown };
        expect(assistant.page).toBeDefined();

        const items: ApiHelpItem[] = [
            { path: 'page.snapshot', desc: '页面快照', mode: 'unary' },
            { path: 'page.eval', desc: '页面内执行 JS', mode: 'unary' },
            { path: 'chat.list', desc: '列房间', mode: 'unary' },
        ];
        expect(botApiHelpOf(items).map((item) => item.path)).toEqual(['chat.list']);
        expect(
            botApiHelpOf(items, { allowPage: true, allowEval: false }).map((item) => item.path),
        ).toEqual(['page.snapshot', 'chat.list']);
        expect(
            botApiHelpOf(items, { allowPage: true, allowEval: true }).map((item) => item.path),
        ).toEqual(['page.snapshot', 'page.eval', 'chat.list']);
    });

    it('Loop 停用（2026-12-26）：chat.setLoopMode / loopModes.* 不进 bot 的 apiHelp 与 api 对象', () => {
        const baseApi = {
            chat: { send: async () => 'ok', setLoopMode: async () => 'x' },
            loopModes: { list: async () => 'x' },
        };
        const scoped = botScopedApi(baseApi, 'bot-1') as {
            loopModes?: unknown;
            chat: { setLoopMode?: unknown; send: unknown };
        };
        expect(scoped.loopModes).toBeUndefined();
        expect(scoped.chat.setLoopMode).toBeUndefined();
        expect(typeof scoped.chat.send).toBe('function');
        const items: ApiHelpItem[] = [
            { path: 'chat.setLoopMode', desc: 'x', mode: 'unary' },
            { path: 'loopModes.list', desc: 'x', mode: 'unary' },
            { path: 'chat.list', desc: 'x', mode: 'unary' },
        ];
        expect(botApiHelpOf(items).map((item) => item.path)).toEqual(['chat.list']);
    });
});
