// model-changed.test.ts —— u32：换模型显性化为 `model-changed` 换段（2026-12-25 批 17）。
//
// 判据（上次真发的有效模型键 vs 当前有效键）：
//   · 变了 → 下一轮轮首强制 0 轮压缩换段，压缩结算行 source / reason = model-changed，
//            时间线自动压缩结论卡也带 model-changed，reset 记录 kind = model-changed；
//   · 未发前 A→B→A 并回 / 从没发过请求 → 不算切换（不换段）。

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { readContextCompactions } from '../src/context-compactions';
import { BOT_A, HUMAN, makeChat, waitFor } from './support/harness';

async function open() {
    const cwd = mkdtempSync(join(tmpdir(), 'model-changed-'));
    const h = await makeChat({ realAgent: true, cwd, mockReply: '好' });
    const say = async (text: string): Promise<void> => {
        const before = h.modelCalls.length;
        await h.chat.say({ text: `@diy ${text}`, author: HUMAN });
        await waitFor(async () => h.modelCalls.length > before, 8_000);
        await waitFor(async () => !h.chat.busy(), 8_000);
    };
    const resets = () => h.store.sessionJournal(BOT_A.id).loadContextState?.()?.resets ?? [];
    const rows = () => readContextCompactions(h.store.db, { botId: BOT_A.id });
    const setModel = async (key: string): Promise<void> => {
        h.store.setBotModel(BOT_A.id, key);
        await h.chat.refreshIdentities();
    };
    const compactCards = () =>
        h
            .items()
            .filter(
                (item) =>
                    item.type === 'notice' &&
                    typeof (item.data as { compact?: unknown }).compact === 'object' &&
                    (item.data as { compact?: unknown }).compact !== null,
            )
            .map(
                (item) =>
                    (item.data as { compact: { origin?: string; trigger?: { kind?: string; label?: string } } })
                        .compact,
            );
    return { h, cwd, say, resets, rows, setModel, compactCards };
}

describe('换模型 → model-changed 强制 0 轮换段（u32）', () => {
    it('下一轮以 model-changed 压缩换段：结算行 / reset / 时间线卡片都标 model-changed', async () => {
        const s = await open();
        await s.say('第一句');
        expect(s.resets()).toHaveLength(0);
        expect(s.rows()).toHaveLength(0);

        await s.setModel('m-other');
        await s.say('第二句');

        // 实际发给模型的新键
        expect(s.h.models.at(-1)).toBe('m-other');
        // reset 记录：显性 kind = model-changed，detail 带 from → to
        const lastReset = s.resets().at(-1);
        expect(lastReset?.kind).toBe('model-changed');
        expect(lastReset?.detail).toContain('m-default');
        expect(lastReset?.detail).toContain('m-other');
        // 压缩结算行：origin=auto / source=model-changed / reason 带 model-changed
        const lastRow = s.rows().at(-1);
        expect(lastRow).toMatchObject({ origin: 'auto', source: 'model-changed' });
        expect(lastRow?.reason).toContain('model-changed');
        // 时间线自动压缩结论卡也带同一份触发信息（Work #350：trigger.kind / label）
        const card = s.compactCards().at(-1);
        expect(card?.origin).toBe('auto');
        expect(card?.trigger?.kind).toBe('model-changed');
        expect(card?.trigger?.label).toContain('model-changed');
        // 旧历史被压掉（0 轮）+ 自查指令进上下文（Work #350：去 digest，改用 history.* 自己找回）
        const last = s.h.modelCalls.at(-1)!;
        const prompt = JSON.stringify(last.doStreamCalls[0]?.prompt ?? []);
        expect(prompt).toContain('已折叠');
        expect(prompt).not.toContain('系统预取的最近上下文');
        expect(prompt).toContain('api.history.timeline');
        // 旧原文不随请求重发（不是整段旧历史又回来了）
        expect(prompt).not.toContain('第一句');
    });

    it('未发前 A→B→A 并回 → 不算切换（不换段、不压缩）', async () => {
        const s = await open();
        await s.say('第一句');
        const before = s.h.modelCalls.length;

        await s.setModel('m-other');
        await s.setModel('m-default');
        await s.say('第二句');

        expect(s.h.modelCalls.length).toBe(before + 1);
        expect(s.resets()).toHaveLength(0);
        expect(s.rows()).toHaveLength(0);
    });

    it('从没发过请求不算切换（首轮前改模型不触发 model-changed 换段）', async () => {
        const s = await open();
        await s.setModel('m-other');
        await s.say('第一句');

        expect(s.h.models.at(-1)).toBe('m-other');
        expect(s.resets()).toHaveLength(0);
        expect(s.rows()).toHaveLength(0);
    });

    it('只改推理强度也走 model-changed（有效模型身份 = 模型键 + effort）', async () => {
        const s = await open();
        await s.say('第一句');
        expect(s.h.efforts.at(-1)).toBe('');

        s.h.store.setBotModel(BOT_A.id, undefined, 'high');
        await s.h.chat.refreshIdentities();
        await s.say('第二句');

        // effort 真的传进了 run（以前 bot 路径没接）
        expect(s.h.efforts.at(-1)).toBe('high');
        const lastReset = s.resets().at(-1);
        expect(lastReset?.kind).toBe('model-changed');
        expect(lastReset?.detail).toContain('effort=high');
        expect(s.rows().at(-1)).toMatchObject({ origin: 'auto', source: 'model-changed' });
    });

    it('未发前把 effort 改回原值 → 不算切换（不换段、不压缩）', async () => {
        const s = await open();
        await s.say('第一句');
        const before = s.h.modelCalls.length;

        s.h.store.setBotModel(BOT_A.id, undefined, 'high');
        s.h.store.setBotModel(BOT_A.id, undefined, '');
        await s.h.chat.refreshIdentities();
        await s.say('第二句');

        expect(s.h.modelCalls.length).toBe(before + 1);
        expect(s.resets()).toHaveLength(0);
        expect(s.rows()).toHaveLength(0);
    });

    it('重启后仍认得上次真发的模型身份（落盘 sentModelSig）→ 跨重启换模型也走 model-changed', async () => {
        const s = await open();
        await s.say('第一句');

        // 进程「关闭」期间改了模型（只改库），再用同一个 store 起重启
        s.h.store.setBotModel(BOT_A.id, 'm-after-restart');
        const restarted = await makeChat({
            realAgent: true,
            cwd: s.cwd,
            mockReply: '好',
            store: s.h.store,
            spec: s.h.spec,
        });
        const before = restarted.modelCalls.length;
        await restarted.chat.say({ text: '@diy 重启后第一句', author: HUMAN });
        await waitFor(async () => restarted.modelCalls.length > before, 8_000);
        await waitFor(async () => !restarted.chat.busy(), 8_000);

        const resets = restarted.store.sessionJournal(BOT_A.id).loadContextState?.()?.resets ?? [];
        expect(resets.at(-1)?.kind).toBe('model-changed');
        const rows = readContextCompactions(restarted.store.db, { botId: BOT_A.id });
        expect(rows.at(-1)).toMatchObject({ origin: 'auto', source: 'model-changed' });
    });
});
