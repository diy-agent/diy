// tests/tool-help.test.ts
// 🎯 工具说明的**分工段**（2026-12-12 u10，借鉴 dsh）：一句话「干什么」几乎人人都写，
// 真正缺的是「什么都用它」的边界 —— read 被 `cat` 顶掉、write 被拿来改几行、bash 变成万能工具。
//
// 这里钉的是**每条说明里必须存在的那句分工**（措辞可以改，但必须继续点明该用谁）。
// 与 tools-surface-golden 的关系：那边钉字节（改文案要签字），这边钉语义（不许把分工删掉）。

import { describe, expect, it } from 'vitest';

import { buildTools } from '../src/build.js';
import { makeShellTool, FALLBACK_SHELL } from '../src/shell/index.js';

const tools = buildTools({ cwd: process.cwd() }) as unknown as Record<string, { description?: string }>;

const description = (name: string): string => String(tools[name]?.description ?? '');

describe('read / write / edit 的说明', () => {
    it('read：说清「别用 cat / head / tail / sed 读文件」，并给例子', () => {
        const text = description('read');
        expect(text).toContain('不要用 bash');
        expect(text).toContain('`cat`');
        expect(text).toContain('offset');
        expect(text).toContain('例：');
    });

    it('write：说清「改几行用 edit、新建才用我」，并给例子', () => {
        const text = description('write');
        expect(text).toContain('`edit`');
        expect(text).toContain('新建');
        expect(text).toContain('例：');
    });

    it('edit：说清「改之前先 read」，并给例子', () => {
        const text = description('edit');
        expect(text).toContain('先 `read`');
        expect(text).toContain('逐字');
        expect(text).toContain('例：');
    });
});

describe('bash 的说明', () => {
    it('有分工段：看文件用 read、改几行用 edit、新建用 write', () => {
        const text = makeShellTool(FALLBACK_SHELL, { cwd: process.cwd(), limits: { bashTimeoutMs: 5_000 } })
            .description;
        expect(text).toContain('分工');
        expect(text).toContain('`read`');
        expect(text).toContain('`edit`');
        expect(text).toContain('`write`');
    });
});
