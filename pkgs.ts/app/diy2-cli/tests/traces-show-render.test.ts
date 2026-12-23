// traces-show-render.test.ts —— `diy2 traces show` 的**人读渲染**（u76 的 c3）。
//
// 为什么要钉这个形状：命令的 JSON 回包是给脚本/别的 bot 的（`--json` 那份不许动），
// 而人看的那几行要说的是「每步多少字节、system 三段各占多少、这一步变了什么」。
// 形状漂了没人会发现（命令照常退出 0），所以用测试钉住三件事：
//   ① 一段多行；② 三节字节都在；③ 「与上一步比」要说清哪一段变了 —— 而不是打个 JSON。

import { describe, expect, it } from 'vitest';

import { renderTurnContent } from '../src/traces';

import type { ContentReport } from '@diy-agent/diy2-observability';

const report: ContentReport = {
    turnId: 'turn-abc',
    source: 'content',
    steps: [
        {
            seq: 1,
            at: '2026-12-12T06:15:22.754Z',
            model: 'demo-model',
            segments: [
                {
                    role: 'message',
                    label: 'system',
                    sha: 'aaa',
                    bytes: 1000,
                    chunks: [
                        { label: 'preamble', bytes: 100, sha: 'p1' },
                        { label: 'help', bytes: 300, sha: 'h1' },
                        { label: 'vars', bytes: 600, sha: 'v1' },
                    ],
                },
                { role: 'tools', sha: 'ttt', bytes: 2000 },
            ],
        },
        {
            seq: 2,
            at: '2026-12-12T06:15:30.000Z',
            model: 'demo-model',
            segments: [
                {
                    role: 'message',
                    label: 'system',
                    sha: 'bbb',
                    bytes: 1100,
                    chunks: [
                        { label: 'preamble', bytes: 100, sha: 'p1' },
                        { label: 'help', bytes: 300, sha: 'h1' },
                        { label: 'vars', bytes: 700, sha: 'v2' },
                    ],
                },
                { role: 'tools', sha: 'ttt', bytes: 2000 },
            ],
            diffFromPrev: [{ role: 'message', label: 'system', change: 'changed' }],
        },
    ],
};

describe('renderTurnContent', () => {
    it('一步一步列出来，system 的三节字节都在', () => {
        const lines = renderTurnContent(report);
        const text = lines.join('\n');
        expect(text).toContain('turn-abc  2 步');
        expect(text).toContain('step 1');
        expect(text).toContain('step 2');
        // 三节各自一行，且带字节数（人要看的是「哪一节在膨胀」）
        expect(text).toMatch(/preamble\s+100 B/);
        expect(text).toMatch(/help\s+300 B/);
        expect(text).toMatch(/vars\s+700 B/);
        // 段角色与 label 都要看得见（真机是 OpenAI 形状：message:system）
        expect(text).toContain('message:system');
        expect(text).toContain('tools');
    });

    it('与上一步比要说清哪一段变了（不是打一坨 JSON）', () => {
        const text = renderTurnContent(report).join('\n');
        expect(text).toContain('与上一步比：system 变了');
        expect(text).not.toContain('{');
    });

    it('正文仓没有这一轮时明说，不假装是空轮', () => {
        const text = renderTurnContent({
            turnId: 'turn-old',
            source: 'none',
            note: '正文仓里没有这一轮的请求',
            steps: [],
        }).join('\n');
        expect(text).toContain('正文仓里没有这一轮');
        expect(text).toContain('正文仓里没有这一轮的请求');
        expect(text).toContain('diy2 traces inspect');
    });
});
