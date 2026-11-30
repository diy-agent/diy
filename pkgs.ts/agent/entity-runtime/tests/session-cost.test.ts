// session-cost.test.ts —— 一轮跑完，session 自己算出这轮花了多少钱
//
// 为什么要有（不只是测 costOf）：单价 × 用量算得对不代表接上了。这条锁的是**接线**：
//   模型键 → 目录里的价目（model.yaml + models.dev 快照）→ 四桶拆分 → 金额 → TurnResult.cost。
// 中间任何一跳断了，单测 costOf 都不会红，而界面上的钱会悄悄变少 / 消失。
//
// 价目走真实文件（临时 home + DIY_MODEL_CONFIG），不用 mock —— mock 掉的正是最容易接错的那段。

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BotSession } from '../src/session';
import type { AgentEvent } from '../src/types';
import type { RunOptions } from '../src/agent';
import type { Turn } from '../src/types';

const MODEL_YAML = `stdProviders:
  acme:
    accounts:
      - type: apiKey
        name: main
        data:
          value: sk-TEST
    filter:
      include: [small-1]
`;

const SNAPSHOT = {
    acme: {
        id: 'acme',
        name: 'Acme',
        npm: '@ai-sdk/openai-compatible',
        api: 'https://acme.example/v1',
        models: {
            // 价目：$0.1 / $0.4 / $0.02 读 / $0.2 写（每 1M tokens）
            'small-1': {
                name: 'Small 1',
                limit: { context: 128000 },
                cost: { input: 0.1, output: 0.4, cache_read: 0.02, cache_write: 0.2 },
            },
        },
    },
};

/** 临时 home：model.yaml + models.dev 快照，返回 DIY_MODEL_CONFIG 该指的文件 */
function writeHome(options: { priced?: boolean } = {}): string {
    const home = mkdtempSync(join(tmpdir(), 'session-cost-'));
    mkdirSync(join(home, 'data'), { recursive: true });
    writeFileSync(join(home, 'model.yaml'), MODEL_YAML, 'utf-8');
    const snapshot =
        options.priced === false
            ? {
                  acme: {
                      ...SNAPSHOT.acme,
                      models: { 'small-1': { name: 'Small 1', limit: { context: 128000 } } },
                  },
              }
            : SNAPSHOT;
    writeFileSync(join(home, 'data', 'models.dev.json'), JSON.stringify(snapshot), 'utf-8');
    return join(home, 'model.yaml');
}

/** 跑一轮：假 run 只报 usage，其余与真 agent 同形状（不然这一轮会被判 unknown） */
async function runTurn(
    config: string,
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number },
): Promise<number | undefined> {
    const previous = process.env['DIY_MODEL_CONFIG'];
    process.env['DIY_MODEL_CONFIG'] = config;
    try {
        let recorded: number | undefined;
        let turn = 0;
        const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
            const turnId = 'turn-1';
            yield { seq: 1, type: 'run.started', turnId, messageId: 'msg-1' };
            input.onStepTranscript?.([{ role: 'assistant', content: [{ type: 'text', text: '好' }] }]);
            input.onUsage?.(usage);
            input.onContextUsage?.({ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
            yield { seq: 2, type: 'text.delta', messageId: 'msg-1', delta: '好' };
            yield { seq: 3, type: 'run.finished', turnId, finishReason: 'stop', steps: 1, maxOutputTokens: 0 };
            yield { seq: 4, type: 'message.completed', messageId: 'msg-1' };
            yield { seq: 5, type: 'run.completed', turnId };
        } as (input: RunOptions) => AsyncIterable<AgentEvent>;

        const session = new BotSession({
            bot: { id: 'bot-1', name: 'bot', color: '#000', persona: '', homeRoomId: 'room-1' },
            // 三段式：account@provider/model（少一段 = 解析不出，价目永远查不到）
            modelKey: 'main@acme/small-1',
            allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
            run,
        });
        session.subscribe((event) => {
            if (event.type === 'turn.end') recorded = event.result.cost;
        });
        session.post({ id: 'm1', text: '你好', messageId: 'msg-1' });
        // 等这一轮收尾（pump 是异步的）
        for (let i = 0; i < 200 && recorded === undefined; i += 1) await new Promise((r) => setTimeout(r, 10));
        return recorded;
    } finally {
        if (previous === undefined) delete process.env['DIY_MODEL_CONFIG'];
        else process.env['DIY_MODEL_CONFIG'] = previous;
    }
}

describe('一轮的花费（session 级）', () => {
    it('模型键 → 目录价目 → 金额（input/output 两桶）', async () => {
        // 1M 输入 × $0.1 + 1M 输出 × $0.4 = $0.5（acme 不是 DeepSeek，没有峰谷倍率）
        const cost = await runTurn(writeHome(), { inputTokens: 1_000_000, outputTokens: 1_000_000 });
        expect(cost).toBeCloseTo(0.5, 9);
    });

    it('缓存读写按各自价算，且不重复收普通输入的价', async () => {
        // 1M 输入里 400k 是缓存读、100k 是缓存写：
        //   500k×0.1 + 400k×0.02 + 100k×0.2 + 0 输出 = 0.05 + 0.008 + 0.02 = 0.078
        const cost = await runTurn(writeHome(), {
            inputTokens: 1_000_000,
            outputTokens: 0,
            cacheReadTokens: 400_000,
            cacheWriteTokens: 100_000,
        });
        expect(cost).toBeCloseTo(0.078, 9);
    });

    it('模型在目录但没配价目 ⇒ 没有金额（不是 0）', async () => {
        const cost = await runTurn(writeHome({ priced: false }), { inputTokens: 100, outputTokens: 10 });
        expect(cost).toBeUndefined();
    });
});
