// normalizeUrls.test.ts —— 「地址写法兜底」的底线行为。
//
// 为什么钉：这条是「模型不遵守时用户还能点开」的最后一道。它一旦失效，
// 表现是**静默的**（地址变成普通文字/坏链接），不跑测试看不出来。

import { describe, expect, it } from 'vitest';

import { hasWrappedUrl, normalizeUrls } from '../src/normalizeUrls';

const URL = 'http://127.0.0.1:4517/__chaos/ui';
const FENCE = '```';

describe('行内地址规范化', () => {
    it('加粗 / 斜体 / 反引号包住的地址都剥成裸的', () => {
        expect(normalizeUrls(`**${URL}**`)).toBe(URL);
        expect(normalizeUrls(`*${URL}*`)).toBe(URL);
        expect(normalizeUrls(`\`${URL}\``)).toBe(URL);
    });

    it('不碰下划线：URL 里本来就有 __（我们自己就有一条 /__chaos/ui）', () => {
        // 曾经按 `__…__` 当强调去剥，把 …/__chaos/ui 切成了 …/chaos/ui__
        expect(normalizeUrls(`__${URL}__`)).toBe(`__${URL}__`);
        expect(normalizeUrls(URL)).toBe(URL);
    });

    it('中文括号 / 全角引号包住的只留地址', () => {
        expect(normalizeUrls(`面板（${URL}）点开`)).toBe(`面板${URL}点开`);
        expect(normalizeUrls(`「${URL}」`)).toBe(URL);
    });

    it('裸地址与普通文字一个字节都不动', () => {
        const text = `看这个 ${URL} 就行；顺便跑 ./sha.sh check。`;
        expect(normalizeUrls(text)).toBe(text);
        expect(normalizeUrls('没有地址的一段话。')).toBe('没有地址的一段话。');
    });

    it('代码块里的地址原样保留（那里是给人看的示例）', () => {
        const text = [FENCE + 'bash', `curl ${URL}`, FENCE, `行内 **${URL}**`].join('\n');
        const expected = [FENCE + 'bash', `curl ${URL}`, FENCE, `行内 ${URL}`].join('\n');
        expect(normalizeUrls(text)).toBe(expected);
    });

    it('hasWrappedUrl 认得出来（给将来的度量用）', () => {
        expect(hasWrappedUrl(`**${URL}**`)).toBe(true);
        expect(hasWrappedUrl(`（${URL}）`)).toBe(true);
        expect(hasWrappedUrl(`裸的 ${URL}`)).toBe(false);
    });
});
