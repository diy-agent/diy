// task-mentions.test.ts —— `@<n>` 任务提及记号的唯一扫描口径（2026-12-20 u35）。

import { describe, expect, it } from 'vitest';

import { taskMentionTokensOf } from '../src/chat';

describe('taskMentionTokensOf', () => {
    it('行首 / 空白后的 `@<n>` 都认，多个按出现顺序带下标', () => {
        expect(taskMentionTokensOf('@1 发消息给他问他在干啥')).toEqual([
            { number: 1, text: '@1', index: 0 },
        ]);
        expect(taskMentionTokensOf('看下 @2，再看 @13 那条')).toEqual([
            { number: 2, text: '@2', index: 3 },
            { number: 13, text: '@13', index: 9 },
        ]);
    });

    it('邮箱 / 紧贴字母数字 / 后面跟字母的都不认', () => {
        expect(taskMentionTokensOf('foo@1.com')).toEqual([]);
        expect(taskMentionTokensOf('x@1')).toEqual([]);
        expect(taskMentionTokensOf('@1a')).toEqual([]);
        expect(taskMentionTokensOf('版本 1.0@2')).toEqual([]);
    });

    it('句子里中文标点 / 换行后也算', () => {
        const tokens = taskMentionTokensOf('第一行\n我@3 看下');
        expect(tokens).toEqual([{ number: 3, text: '@3', index: 5 }]);
    });
});
