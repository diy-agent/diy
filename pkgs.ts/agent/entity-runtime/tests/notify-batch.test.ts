// notify-batch.test.ts —— 激活类通知合批（Work #331 u3）。
//
// 判据：
//   · 窗口内到达的多条激活通知（这里用 job-done 驱动）→ **一轮一条**结构化消息
//     （notice.kind = 'notify-batch' + sources[]），不再 N 条通知各起一轮；
//   · 模型看到的信封同样只有一条 `notify: [{ kind: 'batch', sources: [...] }]`；
//   · 单条通知保持原形状（job-done），不包 batch（向后兼容 UI 作业卡 / 既有断言）。

import type { JobDoneEvent } from '@diy-agent/jobs/node';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

import { BOT_A, makeChat, sleep, waitFor, type Harness } from './support/harness';

function jobEvent(runId: string, command: string): JobDoneEvent {
    return {
        taskUri: `chat:1#${BOT_A.id}`,
        text: `${command} 结束（退出码 0）`,
        notify: {
            kind: 'job-done',
            text: `[后台进程结束] ${runId} · exited 0`,
            run: runId,
            state: 'exited',
            exitCode: 0,
            signal: null,
            durationMs: 1000,
            command,
            tail: 'ok',
        },
        run: { id: runId },
    } as unknown as JobDoneEvent;
}

function userTexts(messages: Harness['seen'][number]): string[] {
    return messages
        .filter((message) => message.role === 'user')
        .map((message) =>
            typeof message.content === 'string'
                ? message.content
                : Array.isArray(message.content)
                  ? (message.content as Array<{ type?: string; text?: string }>)
                        .filter((part) => part.type === 'text' && typeof part.text === 'string')
                        .map((part) => part.text as string)
                        .join('')
                  : '',
        );
}

describe('激活类通知合批（notify-batch）', () => {
    it('窗口内 3 条 job 完成 → 一轮、一条 notify-batch 通知（sources 3 项）', async () => {
        const h = await makeChat({ notifyBatchMs: 60 });
        await h.chat.notifyJobDone({ chatId: h.chat.id, botId: BOT_A.id }, jobEvent('run-1', 'cmd-1'));
        await h.chat.notifyJobDone({ chatId: h.chat.id, botId: BOT_A.id }, jobEvent('run-2', 'cmd-2'));
        await h.chat.notifyJobDone({ chatId: h.chat.id, botId: BOT_A.id }, jobEvent('run-3', 'cmd-3'));
        await waitFor(() => h.runs.length > 0);
        // 只开了一轮（不是 3 轮）
        await sleep(120);
        expect(h.runs).toEqual(['diy']);
        const notices = h.items().filter((item) => item.type === 'notice');
        expect(notices).toHaveLength(1);
        const notice = notices[0]!;
        expect(notice.data.kind).toBe('notify-batch');
        expect(notice.data.count).toBe(3);
        expect(notice.data.sources?.map((source) => source.kind)).toEqual(['job-done', 'job-done', 'job-done']);
        expect(notice.data.text).toContain('cmd-1');
        expect(notice.data.text).toContain('cmd-3');
        // 模型看到的信封：一条 batch notify，带多来源
        const texts = userTexts(h.seen[0]!);
        const batch = texts
            .map((text) => load(text) as { notify?: Array<Record<string, unknown>> })
            .find((envelope) => Array.isArray(envelope.notify) && envelope.notify[0]?.['kind'] === 'batch');
        expect(batch).toBeDefined();
        expect(batch!.notify).toHaveLength(1);
        expect(batch!.notify![0]!['count']).toBe(3);
        expect((batch!.notify![0]!['sources'] as unknown[]).length).toBe(3);
    });

    it('多来源：job 完成 + 其他激活类通知（enqueueActivation）合进同一条 batch', async () => {
        const h = await makeChat({ notifyBatchMs: 60 });
        const bot = await h.chat.bot();
        expect(bot).toBeDefined();
        await h.chat.notifyJobDone({ chatId: h.chat.id, botId: BOT_A.id }, jobEvent('run-1', 'cmd-1'));
        h.chat.enqueueActivation(bot!, {
            text: '[步骤催办] 等回执超时',
            itemText: '步骤「回传」已等待回执超时',
            notify: { kind: 'work-steps', text: '步骤「回传」已等待回执超时' },
            at: Date.now(),
            source: { kind: 'system', id: 'work-steps', label: 'work-steps' },
            data: { kind: 'work-steps' },
        });
        await waitFor(() => h.runs.length > 0);
        await sleep(120);
        expect(h.runs).toEqual(['diy']);
        const notice = h.items().find((item) => item.type === 'notice');
        expect(notice?.data.kind).toBe('notify-batch');
        expect(notice?.data.sources?.map((source) => source.kind)).toEqual(['job-done', 'work-steps']);
    });

    it('单条通知保持原形状（job-done），不包 batch', async () => {
        const h = await makeChat({ notifyBatchMs: 40 });
        await h.chat.notifyJobDone({ chatId: h.chat.id, botId: BOT_A.id }, jobEvent('run-9', 'solo'));
        await waitFor(() => h.runs.length > 0);
        const notices = h.items().filter((item) => item.type === 'notice');
        expect(notices).toHaveLength(1);
        expect(notices[0]!.data.kind).toBe('job-done');
        expect(notices[0]!.data.job?.run).toBe('run-9');
    });
});
