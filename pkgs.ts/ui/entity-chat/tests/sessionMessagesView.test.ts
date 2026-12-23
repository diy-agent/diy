// sessionMessagesView.test.ts —— 「原始消息」页签的展示口径（2026-12-23 用户）：
//   · wire 是紧凑 JSON（省 token），页面默认翻成 YAML 方便看 —— 多行文本用块标量 `|`
//   · 右上角可切「JSON（模型原样）」= row.content 原字节（这里只测 YAML 翻译 + 标签）
//   · 解析不了（裸文本 / 老 YAML 信封）原样返回，不吞证据

import { describe, expect, it } from 'vitest';

import { labelOf, yamlViewOf } from '../src/components/SessionMessagesView';

const row = (content: string, role = 'user') => ({ seq: 1, turn: 1, at: 0, kind: 'message', role, content, raw: '' });

describe('yamlViewOf：紧凑 JSON 信封 → 给人看的 YAML', () => {
    it('多行文本落成块标量 `|`（不是一整行转义串）', () => {
        const content = JSON.stringify({ chat: [{ from: 'human:我', text: '第一行\n第二行' }] });
        expect(yamlViewOf(content)).toBe(
            ['chat:', '  - from: human:我', '    text: |', '      第一行', '      第二行'].join('\n'),
        );
    });

    it('嵌套结构按层级展开（键序保持原样）', () => {
        const content = JSON.stringify({ vars: { docs: { a: { size: 3 } } } });
        expect(yamlViewOf(content)).toBe(['vars:', '  docs:', '    a:', '      size: 3'].join('\n'));
    });

    it('不是 JSON（裸文本 / 老 YAML 信封）→ 原样返回', () => {
        expect(yamlViewOf('就是一句话')).toBe('就是一句话');
        expect(yamlViewOf('chat:\n  - from: agent:diy')).toBe('chat:\n  - from: agent:diy');
    });
});

describe('labelOf：按信封顶层键认类型（JSON 现行 / YAML legacy 都认）', () => {
    it('JSON 信封：chat / notify / vars / help', () => {
        expect(labelOf(row(JSON.stringify({ chat: [] })))).toBe('chat 发言');
        expect(labelOf(row(JSON.stringify({ notify: [] })))).toBe('notify 事件');
        expect(labelOf(row(JSON.stringify({ vars: {} })))).toBe('vars 增量');
        expect(labelOf(row(JSON.stringify({ help: {}, vars: {} }), 'system'))).toBe('system 信封');
    });

    it('legacy YAML 信封仍认得出来；普通正文退回 role', () => {
        expect(labelOf(row('vars:\n  a: 1'))).toBe('vars 增量');
        expect(labelOf(row('chat:\n  - from: human:我'))).toBe('chat 发言');
        expect(labelOf(row('就是一句话'))).toBe('user');
    });
});
