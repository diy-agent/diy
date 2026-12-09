// artifactsView.test.tsx —— 任务的「产物」独立视图（2026-11-30 用户裁：A 默认，B/C/D/E 可切）。
//
// 钉三件事（都是真渲一遍才看得见的）：
//   1. 默认是「列表」形态，五个形态开关都在
//   2. 归属是**目标/需求标题**而不是 id（`unitTitle` 由服务端 join 出来）
//   3. 所属需求/目标已完成的产物**默认不铺**，开关可以找回
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import type { UnitArtifact } from '@diy-agent/chat-transport-rpc';

const rows = { value: [] as UnitArtifact[] };

vi.mock('../src/useUnitArtifacts', () => ({
    useRoomArtifacts: () => ({ rows: rows.value, error: null }),
}));

const { ArtifactsView } = await import('../src/components/ArtifactsView');

function artifact(extra: Partial<UnitArtifact> = {}): UnitArtifact {
    return {
        id: 'art-1',
        entityId: 'task-1',
        // 产物必须有归属（2026-11-30 裁：没有全局产物）
        unitId: 'need-1',
        kind: 'doc',
        url: 'docs/plans/x.md',
        label: 'x.md',
        title: '',
        unitTitle: '某条需求',
        unitStatus: 'open',
        status: 'live',
        createdAt: 1,
        checkedAt: null,
        ...extra,
    };
}

const room = { id: 'task-1', type: 'task', name: '任务', data: {} } as never;

describe('产物视图', () => {
    it('默认列表形态，五个形态开关都在', () => {
        rows.value = [artifact({ title: '四状态 UI demo' })];
        const html = renderToStaticMarkup(<ArtifactsView room={room} />);
        expect(html).toContain('四状态 UI demo');
        for (const label of ['列表', '按归属', '按种类', '按路径', '卡片']) expect(html).toContain(label);
        expect(html).toContain('产物 1');
    });

    it('归属显示需求标题（不是 id）；没有归属的旧数据不显示', () => {
        rows.value = [
            artifact({ id: 'a1', unitId: 'wf-ui', unitTitle: '四状态 UI', unitStatus: 'open', title: '需求里的产物' }),
            artifact({ id: 'a2', unitId: '', unitTitle: '', unitStatus: '', title: '任务级旧数据' }),
        ];
        const html = renderToStaticMarkup(<ArtifactsView room={room} />);
        expect(html).toContain('四状态 UI');
        expect(html).not.toContain('wf-ui');
        expect(html).not.toContain('任务级旧数据'); // 2026-11-30：不再有全局产物
    });

    it('所属需求已完成的产物默认收起，并告诉人收了几条', () => {
        rows.value = [
            artifact({ id: 'a1', title: '还在做' }),
            artifact({
                id: 'a2',
                title: '已完成需求的东西',
                unitId: 'u-done',
                unitTitle: '老需求',
                unitStatus: 'closed',
            }),
        ];
        const html = renderToStaticMarkup(<ArtifactsView room={room} />);
        expect(html).toContain('还在做');
        expect(html).not.toContain('已完成需求的东西');
        expect(html).toContain('已完成 1 已收起');
    });

    it('空账本说清楚怎么才会有产物', () => {
        rows.value = [];
        const html = renderToStaticMarkup(<ArtifactsView room={room} />);
        expect(html).toContain('还没有产物');
        expect(html).toContain('work_artifact');
    });
});
