// rpc-identity-params.test.ts —— RPC 入参里的「谁调用 / 从哪来」审计护栏（Work #336 u3）。
//
// 口径（#274 u5 + #336）：
//   · 调用者身份 / 来源一律走 RPC 上下文（header：actor / via）—— 入参里不许再出现
//     `actor` / `callerBotId` / `senderBotId` 这类「谁调用」字段；
//   · `botId` / `*BotId` 只留 **target 语义**（选哪个 bot 的会话 / 轮次 / 执行者行，如 chat.cancel.botId）；
//   · `source` 只留给非身份的来源标记（附件来源 / 诊断分类 / 历史源过滤）。
import { describe, expect, it } from 'vitest';

import { _flattenRouter } from '@diy-agent/rpc';

import { diyApi } from '../src/api';

function inputKeysOf(path: string): string[] {
    const entry = Object.entries(_flattenRouter(diyApi)).find(
        ([key]) => key === path || key.endsWith(`.${path}`),
    );
    if (entry === undefined) throw new Error(`契约里找不到 ${path}`);
    return Object.keys(entry[1].inputSchema.shape as Record<string, unknown>);
}

describe('RPC 入参身份字段审计（Work #336 u3）', () => {
    it('没有任何「谁调用」字段（actor / callerBotId / senderBotId / sourceBotId / fromBotId）', () => {
        const banned = new Set(['actor', 'callerBotId', 'senderBotId', 'sourceBotId', 'fromBotId']);
        const offenders: string[] = [];
        for (const [path, proc] of Object.entries(_flattenRouter(diyApi))) {
            const shape = proc.inputSchema.shape as Record<string, unknown>;
            for (const key of Object.keys(shape)) {
                if (banned.has(key)) offenders.push(`${path}.${key}`);
            }
        }
        expect(offenders).toEqual([]);
    });

    it('source 只剩非身份的来源标记（附件来源 / DOM 干扰分类）；身份来源已撤', () => {
        const allowed = new Set(['attachment.put', 'telemetry.domIncident']);
        const offenders: string[] = [];
        for (const [path, proc] of Object.entries(_flattenRouter(diyApi))) {
            const short = path.replace(/^diy\./, '');
            const shape = proc.inputSchema.shape as Record<string, unknown>;
            if ('source' in shape && !allowed.has(short)) offenders.push(`${short}.source`);
        }
        expect(offenders).toEqual([]);
        expect(inputKeysOf('chat.send')).not.toContain('source');
    });
});
