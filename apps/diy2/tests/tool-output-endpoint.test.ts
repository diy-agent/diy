// tests/tool-output-endpoint.test.ts —— `GET /api/tool-output?call=<itemId>` 的**两种来源**。
//
// 账本 tool-fulltext：以前这条端点只服务「正文在库外」（`data.output.ref`）的条目，
// 库内的 `data.result` 一律 404「不在库外」—— 而 history 回包会把 >120 字的结果裁掉，
// 于是 120 字 ~ 64KB 的输出在界面上只剩一句「历史里只带前 120 字」，**点不开全文**，
// 人核对不了 bot 当时看到了什么。这里钉住三点：
//   · 库内 result 能原样取回（含中文，字节长度对）；
//   · 结构化结果 JSON 化后也能看，不是 404；
//   · 真没有正文（运行中 / 失败不留结果）才是 404，且话说清。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '@diy-agent/entity-runtime';
import type { Item } from '@diy-agent/protocol';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiy2App, type Diy2App } from '../server/app';
import { resolveConfig } from '@diy-agent/diy2-runtime';
import { seedSampleChats } from '@diy-agent/diy2-maintenance';

const moduleDir = join(import.meta.dirname, '..');
const CHAT = 'task:t-001';

const AUTHOR = { id: 'bot:b1', name: 'bot', color: '#111', role: 'bot' as const };

function toolItem(id: string, data: Record<string, unknown>): Item {
    return { id, seq: 1, turn: 1, turnId: 't1', at: 1, status: 'done', author: AUTHOR, type: 'tool', data } as Item;
}

let home = '';
let app: Diy2App;
let server: Server;
let port = 0;

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy2-toolout-'));
    // 先种房间与条目，再交给 app 自己开库（两个 DatabaseSync 同时写会撞 BUSY，见 rpc.test）。
    const fixture = openStore(join(home, 'diy2.db'));
    seedSampleChats(fixture);
    fixture.appendItem(CHAT, toolItem('tool-call_inline', { name: 'read', state: 'ok', result: '中'.repeat(300) }));
    fixture.appendItem(
        CHAT,
        toolItem('tool-call_obj', { name: 'bash', state: 'ok', result: { stdout: 'hello', exitCode: 0 } }),
    );
    fixture.appendItem(CHAT, toolItem('tool-call_running', { name: 'bash', state: 'running' }));
    fixture.db.close();

    app = await createDiy2App({
        config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home } }),
        webDir: null,
    });
    server = createServer(app.handle);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没有端口');
    port = address.port;
});

afterEach(async () => {
    app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
});

const get = (call: string): Promise<Response> =>
    fetch(`http://127.0.0.1:${String(port)}/api/tool-output?call=${encodeURIComponent(call)}`);

describe('GET /api/tool-output', () => {
    it('库内 result：原样回全文（被 history 裁掉的那段也能取回）', async () => {
        const res = await get('tool-call_inline');
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.text()).toBe('中'.repeat(300));
    });

    it('结构化结果：JSON 化后能看，不是 404', async () => {
        const res = await get('tool-call_obj');
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(JSON.parse(body)).toEqual({ stdout: 'hello', exitCode: 0 });
    });

    it('没有正文（还在跑 / 失败不留结果）：404 + 话说清', async () => {
        const res = await get('tool-call_running');
        expect(res.status).toBe(404);
        expect(((await res.json()) as { error: string }).error).toContain('没有输出正文');
    });

    it('未知条目：404（不是 500）', async () => {
        const res = await get('tool-nope');
        expect(res.status).toBe(404);
    });
});
