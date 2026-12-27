// tests/context-signal.test.ts —— 上下文变化来源（signal → causes）在房间层的接线（u15）。
//
// 背景（2026-12-27 用户裁）：UI 上的操作（验收 / 取消 / 删WorkItem）要先显示为一个操作事件，
// 再作为 context 变化来源投递到 user message。这里钉**房间层**那半：
// 操作方调用 `signalContext({ path, cause })` 之后，下一步的 updates 里对应单元带 `causes`。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { HUMAN, makeChat, waitFor } from './support/harness';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmpCwd(): string {
    const dir = mkdtempSync(join(tmpdir(), 'entity-signal-'));
    dirs.push(dir);
    return dir;
}

describe('signalContext：UI 操作 → 上下文变化来源（causes）', () => {
    it('signalContext 记下的 cause 会挂到下一步 updates 的对应单元上', async () => {
        const h = await makeChat({ cwd: tmpCwd() });
        // 第一轮 + 一次预估：把 context 会话建起来（开段快照即 baseline）
        await h.chat.say({ text: '先看一眼', author: HUMAN });
        await waitFor(async () => !h.chat.busy());
        await h.chat.nextRequestEstimate();

        // 让 journal 单元真的变（净零变化的信号不会挂 causes），并记一条来源
        h.store.appendJournal(h.spec.id, { kind: 'decision', text: '选了 A' });
        h.chat.signalContext({ path: 'journal', cause: '人点了「验收」：批 1 收口' });

        const est = await h.chat.nextRequestEstimate();
        expect(est.text).toContain('causes');
        expect(est.text).toContain('人点了「验收」：批 1 收口');
        expect(est.text).toContain('updates');
    });

    it('单元没真变 → causes 不出现（净零信号不污染上下文）', async () => {
        const h = await makeChat({ cwd: tmpCwd() });
        await h.chat.say({ text: '先看一眼', author: HUMAN });
        await waitFor(async () => !h.chat.busy());
        await h.chat.nextRequestEstimate();

        // 只记信号、不改任何上下文值
        h.chat.signalContext({ path: 'journal', cause: '这条不该出现' });

        const est = await h.chat.nextRequestEstimate();
        expect(est.text).not.toContain('这条不该出现');
    });
});
