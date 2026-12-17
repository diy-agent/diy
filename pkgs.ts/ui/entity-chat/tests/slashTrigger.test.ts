// slashTrigger.test.ts —— 输入框末尾 `/…` 查询（u70/u71）。
//
// 判据：行首与正文后都能触发；`/skill:名` 的冒号/斜杠归一回空格给 fuzzyMatch；
// 中文查询可用；路径 / URL 里紧贴字母的 `/skill:...` 不误触发；查询到空白就收菜单。
import { describe, expect, it } from 'vitest';

import { slashTriggerOf } from '../src/composer/slashTrigger';

describe('slashTriggerOf', () => {
    it('行首 / 正文后 / 中文后都能触发', () => {
        expect(slashTriggerOf('/')).toEqual({ query: '', tokenLength: 1 });
        expect(slashTriggerOf('先写点文字 /')).toEqual({ query: '', tokenLength: 1 });
        expect(slashTriggerOf('先写点文字 /skill:de')).toEqual({ query: 'skill de', tokenLength: 9 });
        // 中文直接贴 slash（中文不是 ASCII 词字符，不算词中路径）
        expect(slashTriggerOf('你好/skill:de')).toEqual({ query: 'skill de', tokenLength: 9 });
    });

    it('中文查询可以过滤技能（`/诊断`）', () => {
        expect(slashTriggerOf('/诊断')).toEqual({ query: '诊断', tokenLength: 3 });
        expect(slashTriggerOf('帮我 /诊断')).toEqual({ query: '诊断', tokenLength: 3 });
    });

    it('路径 / URL 里的 `/skill:` 不算命令；空白 / 普通文本返回 null', () => {
        expect(slashTriggerOf('foo/skill:demo')).toBeNull();
        expect(slashTriggerOf('https://example.com/skill:demo')).toBeNull();
        expect(slashTriggerOf('http://')).toBeNull();
        expect(slashTriggerOf('/skill:demo ')).toBeNull();
        expect(slashTriggerOf('普通文本')).toBeNull();
    });
});
