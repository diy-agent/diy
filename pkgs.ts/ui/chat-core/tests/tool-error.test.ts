// tests/tool-error.test.ts — 入参校验失败翻人话（纯显示层）
import { describe, expect, it } from 'vitest';

import { humanizeToolError } from '../src/tool-error';

/** 真样本：2026-12-12 16:14:27 模型漏给 cwd 被 SDK 拒掉的那条（原文逐字） */
const REAL = `AI_InvalidToolInputError: Invalid input for tool bash: AI_TypeValidationError: Type validation failed: Value: {"command":"git status --porcelain"}.
Error message: [
  {
    "expected": "string",
    "code": "invalid_type",
    "path": [
      "cwd"
    ],
    "message": "Invalid input: expected string, received undefined"
  }
]`;

describe('humanizeToolError', () => {
    it('缺必填参数 ⇒ 说清哪个参数、这次没执行', () => {
        const view = humanizeToolError(REAL);
        expect(view).toBeDefined();
        expect(view?.label).toBe('入参被拒');
        expect(view?.summary).toContain('`cwd`');
        expect(view?.summary).toContain('没有执行');
        // 原文一字不动留着（折叠里给想深究的人）
        expect(view?.raw).toBe(REAL);
    });

    it('类型不对（不是缺参）⇒ 说「类型不对」', () => {
        const view = humanizeToolError(
            `AI_InvalidToolInputError: Invalid input for tool read: AI_TypeValidationError: Type validation failed.
Error message: [{"expected":"string","code":"invalid_type","path":["path"],"message":"Invalid input: expected string, received number"}]`,
        );
        expect(view?.summary).toContain('`path`');
        expect(view?.summary).toContain('类型不对');
    });

    it('认得出来但解析不出 issue ⇒ 给一句通用说明，不抛', () => {
        const view = humanizeToolError('AI_InvalidToolInputError: Invalid input for tool bash: boom');
        expect(view?.summary).toContain('bash');
        expect(view?.summary).toContain('没过校验');
    });

    it('别的错误 ⇒ undefined（调用方退回原文）', () => {
        expect(humanizeToolError('Error: ENOENT: no such file or directory')).toBeUndefined();
    });
});
