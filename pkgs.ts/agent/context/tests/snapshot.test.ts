// snapshot.test.ts —— 核心上下文保证的**纯函数契约**（旧 diy1 `context-cache-delta.test.ts` 的
// 当前包版本；随 diy-app 删除时丢过，2026-12-18 补回）。
//
// 四条铁律（2026-10-31 用户口径 / ##520）：
//   ① 首轮：变量树全量放 system（help + vars）；
//   ② 同段快照：system 逐字复用，live 变了也不用；
//   ③ 变量变了：只把变化的原子单元塞进 user 增量，不改历史、不改 system；
//   ④ 只有换段（压缩 / help 段变了）+ 老格式 + 首次才重建 system；重启同段逐字复用。
//
// ⚠️ **严肃性**：这是缓存前缀的**纯函数契约测试**，不是普通单测 —— 改断言前先证明
// 不会破坏「段内 system 不变 / 只追加 user 增量」；宿主级等价断言在
// `entity-runtime/tests/context-prefix-stability.test.ts`。

import { describe, expect, it } from 'vitest';

import { buildDelivery } from '../src/delivery.js';
import { userEnvelope } from '../src/envelope.js';
import { hasTopLevelVars, segmentSystemSnapshotOf, segmentSystemTextOf } from '../src/snapshot.js';
import { stepDeltaOf } from '../src/step-delta.js';

const UNITS = ['task.state', 'task.body', 'self'];
const globalsOf = (task: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
    task: { state: 'open', body: '正文一', ...task },
    self: { tokens: 1 },
    ...extra,
});
const deliveryOf = (task: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    buildDelivery(globalsOf(task, extra), undefined, UNITS);

describe('段首快照判据：什么时候复用、什么时候重建', () => {
    const snap = JSON.stringify({ help: { x: 'y' }, vars: { a: 1 } });
    const live = JSON.stringify({ help: { x: 'y' }, vars: { a: 999 } });

    it('首轮没有快照 → 用现算那份（first）', () => {
        expect(segmentSystemTextOf({ liveText: live })).toBe(live);
        expect(segmentSystemTextOf({ liveText: live, lastText: null })).toBe(live);
        expect(segmentSystemSnapshotOf({ liveText: live }).reason).toBe('first');
    });

    it('★ 同段有快照 → 逐字复用（live 变了也不用），reason = reuse', () => {
        const r = segmentSystemSnapshotOf({ liveText: live, lastText: snap, lastCompactAt: 'T', boundaryAt: 'T' });
        expect(r.text).toBe(snap);
        expect(r.reason).toBe('reuse');
        expect(segmentSystemTextOf({ liveText: live, lastText: snap })).toBe(snap);
    });

    it('★ 压缩换了段 → 必须重建（segment-changed）', () => {
        expect(segmentSystemSnapshotOf({ liveText: live, lastText: snap, lastCompactAt: 'T1', boundaryAt: 'T2' }).reason).toBe(
            'segment-changed',
        );
        expect(
            segmentSystemTextOf({ liveText: live, lastText: snap, lastCompactAt: 'T1', boundaryAt: 'T2' }),
        ).toBe(live);
    });

    it('老格式（YAML 信封 / 没有顶层 vars）→ 重建（legacy-format）；缩进的 help 说明不算', () => {
        const old = 'help:\n  vars:\n    desc: 缩进的说明\nsystem:\n  a: 1\n';
        const oldJson = JSON.stringify({ help: { vars: { desc: '缩进的说明' } }, system: { a: 1 } });
        expect(hasTopLevelVars(oldJson)).toBe(false);
        expect(segmentSystemSnapshotOf({ liveText: live, lastText: oldJson }).reason).toBe('legacy-format');
        expect(hasTopLevelVars(old)).toBe(false);
        expect(segmentSystemSnapshotOf({ liveText: live, lastText: old }).reason).toBe('legacy-format');
        expect(segmentSystemTextOf({ liveText: live, lastText: old })).toBe(live);
    });

    it('变量树为空 ⇒ `"vars":{}` 仍是新格式，必须复用', () => {
        const empty = buildDelivery({}, undefined, []);
        expect(hasTopLevelVars(empty.text.text)).toBe(true);
        expect(empty.text.text).toContain('"vars":{}');
        expect(segmentSystemTextOf({ liveText: live, lastText: empty.text.text })).toBe(empty.text.text);
    });
});

describe('变量增量：只发变化的原子单元，不改 system / 历史', () => {
    it('★ 改一个单元 → 增量只含该单元，键序稳定', () => {
        const prev = deliveryOf();
        const next = deliveryOf({ body: '正文二' });
        const delta = stepDeltaOf(prev, next, UNITS);
        expect(delta.paths).toEqual(['task.body']);
        expect(delta.text).toBe('{"vars":[{"path":["task","body"],"set":"正文二"}]}');
        expect(delta.text).not.toContain('正文一');
        expect(delta.text).not.toContain('"state"');
        expect(next.text.text).not.toBe(prev.text.text); // 全量渲染会变，但段首由快照冻结
    });

    it('同时改两个单元 → 都发、顺序稳定', () => {
        const prev = deliveryOf();
        const next = deliveryOf({ state: 'closed', body: '正文二' });
        const delta = stepDeltaOf(prev, next, UNITS);
        expect(delta.paths).toEqual(['task.body', 'task.state']);
        expect(delta.text.startsWith('{"vars":[')).toBe(true);
        expect(delta.text).not.toContain('\n');
    });

    it('什么都没变 → 空串（不注入、不加字节、前缀不动）', () => {
        const delta = stepDeltaOf(deliveryOf(), deliveryOf(), UNITS);
        expect(delta.text).toBe('');
        expect(delta.paths).toEqual([]);
        expect(delta.part.bytes).toBe(0);
    });

    it('单元整体消失 → 变更项 delete:true（不发等于模型继续用旧值）', () => {
        const prev = deliveryOf();
        const next = buildDelivery({ task: { state: 'open', body: '正文一' } }, undefined, UNITS);
        const delta = stepDeltaOf(prev, next, UNITS);
        expect(delta.paths).toContain('self');
        expect(delta.text).toContain('{"path":["self"],"delete":true}');
    });

    it('增量 + 当轮发言都是合法 JSON 信封，可合成一份；历史消息一条不变、只追加尾部', () => {
        const prev = deliveryOf();
        const delta = stepDeltaOf(prev, deliveryOf({ body: '正文二' }), UNITS);
        const inbound = userEnvelope({ chat: [{ from: 'human:我', text: '下一句' }] });
        const history = [{ role: 'user', content: '第一句' }, { role: 'assistant', content: '好' }];
        const parsed = {
            ...(JSON.parse(delta.text) as Record<string, unknown>),
            ...(JSON.parse(inbound) as Record<string, unknown>),
        } as { vars?: Array<{ path: string[]; set?: unknown }>; chat?: Array<{ text: string }> };
        const bodyChange = parsed.vars?.find((c) => c.path.join('.') === 'task.body');
        expect(bodyChange?.set).toBe('正文二');
        expect(parsed.chat?.[0]?.text).toBe('下一句');
        const nextMessages = [...history, { role: 'user', content: JSON.stringify(parsed) }];
        expect(nextMessages.slice(0, history.length)).toEqual(history);
    });
});
