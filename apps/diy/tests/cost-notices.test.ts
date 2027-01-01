// cost-notices.test.ts —— 花费异常 → 状态箱 channel='cost'（Work #347 u5）。
//
// 钉：
//   · 判据唯一一份 costAnomalyByChat：self 且当前版本才计 bug；旧版本 self 不计；provider=warn 不建 notice；
//   · 有 bug → channel='cost' 状态式 notice（conditionKey=cost:bug:<chatId>，level=inbox，evidence 带 bugN/wasted/chatId/costPath）；
//   · 条件归零 → present 为空（applyNotices 负责 resolved）。

import { describe, expect, it } from 'vitest';

import type { ApplyNoticesInput, ApplyNoticesResult } from '@diy-agent/entity-runtime';
import type { CostAnalysis, CostRequest } from '@diy-agent/diy-observability';

import { costAnomalyByChat, mountCostNoticeWatch, sumCostAnomaly } from '../server/cost-notices';

function req(over: Partial<CostRequest> & { chatId: string; attr: CostRequest['attr'] }): CostRequest {
    return {
        id: 1,
        botId: 'b1',
        turn: 1,
        turnId: 't1',
        step: 1,
        kind: 'main',
        modelKey: null,
        account: 'a',
        provider: 'p',
        model: 'm',
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 1,
        durationMs: 100,
        status: 'ok',
        finishReason: 'stop',
        at: 1000,
        startedAt: 900,
        hitRatio: 0,
        cmpState: 'changed',
        diffText: '',
        gapMin: null,
        sameTurn: true,
        appended: null,
        prevLen: null,
        hitCost: 0.5,
        wasted: 0.5,
        appVersion: '1.0',
        ...over,
    } as CostRequest;
}

function analysis(requests: CostRequest[]): CostAnalysis {
    const chatIds = [...new Set(requests.map((r) => r.chatId))];
    return {
        generatedAt: 1,
        scope: 'all',
        chatId: null,
        chats: chatIds.map((id) => ({ id, name: id === 'c1' ? '房间一' : id })),
        requests,
        byVersion: [],
        byContext: [],
    } as unknown as CostAnalysis;
}

describe('costAnomalyByChat（花费异常唯一判据）', () => {
    it('bug 只计当前版本 self；旧版本 self 不计；warn(provider) 单独计但不进 bug', () => {
        const data = analysis([
            req({ chatId: 'c1', attr: 'self', appVersion: '1.0', wasted: 0.12 }),
            req({ chatId: 'c1', attr: 'self', appVersion: '1.0', wasted: 0.03 }),
            req({ chatId: 'c1', attr: 'self', appVersion: '0.9', wasted: 5 }),
            req({ chatId: 'c1', attr: 'provider', wasted: 0.2 }),
            req({ chatId: 'c2', attr: 'hit', wasted: null }),
            req({ chatId: 'c2', attr: 'provider', wasted: 0.4 }),
        ]);
        const map = costAnomalyByChat(data, '1.0');
        const c1 = map.get('c1');
        expect(c1).toMatchObject({ bugN: 2, warnN: 1, total: 4 });
        expect(c1?.wasted).toBeCloseTo(0.15, 5);
        const c2 = map.get('c2');
        expect(c2).toMatchObject({ bugN: 0, warnN: 1, total: 2 });
        // scope=chat 只汇总该房间
        expect([...costAnomalyByChat(data, '1.0', 'c2').keys()]).toEqual(['c2']);
        const sum = sumCostAnomaly(map);
        expect(sum.bug).toEqual({ n: 2, wasted: c1?.wasted });
        expect(sum.total).toBe(6);
    });
});

describe('mountCostNoticeWatch（cost 异常 notice 扫描）', () => {
    it('有 bug → channel=cost 状态式 notice；条件归零 → present=[]（交给 applyNotices resolved）', async () => {
        const inputs: ApplyNoticesInput[] = [];
        let resolveNext: string[] = [];
        const store = {
            applyNotices: async (input: ApplyNoticesInput): Promise<ApplyNoticesResult> => {
                inputs.push(input);
                return {
                    newIds: [],
                    reopenedIds: [],
                    resolvedIds: resolveNext,
                    notifyAskIds: [],
                    changed: input.present.length > 0 || resolveNext.length > 0,
                };
            },
        };
        let requests = [
            req({ chatId: 'c1', attr: 'self', appVersion: '1.0', wasted: 0.12 }),
            req({ chatId: 'c2', attr: 'provider', wasted: 0.4 }),
        ];
        let broadcasts = 0;
        const watch = mountCostNoticeWatch({
            store,
            analyze: async () => ({ data: analysis(requests), currentVersion: '1.0' }),
            broadcastActivity: () => {
                broadcasts += 1;
            },
            now: () => 1000,
        });
        const first = await watch.scanOnce();
        expect(first.present).toBe(1);
        expect(broadcasts).toBe(1);
        const input = inputs[0]!;
        expect(input.channel).toBe('cost');
        expect(input.kinds).toEqual(['cost-cache-bug']);
        expect(input.subjectKinds).toEqual(['chat']);
        const notice = input.present[0]!;
        expect(notice.id).toBe('cost:bug:c1');
        expect(notice.conditionKey).toBe('cost:bug:c1');
        expect(notice.level).toBe('inbox');
        expect(notice.title).toContain('我们破坏缓存 1 次');
        expect(notice.title).toContain('房间一');
        expect(notice.evidence).toMatchObject({ chatId: 'c1', bugN: 1, wasted: 0.12, costPath: '/cost/chat/c1' });

        // 条件归零（不再有当前版本 self）→ present 空 → 交给 applyNotices resolved
        requests = [req({ chatId: 'c1', attr: 'hit', wasted: null })];
        resolveNext = ['cost:bug:c1'];
        const second = await watch.scanOnce();
        expect(second.present).toBe(0);
        expect(second.resolved).toEqual(['cost:bug:c1']);
        expect(inputs[1]?.present).toEqual([]);
    });
});
