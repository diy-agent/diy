// composer-keydown.test.ts —— 输入框「吃掉按键」的判据（2026-12-21 用户报的回车发送 bug）。
//
// bug：多行文本**中间**按回车发送时，文本先被插了一个换行、发送成功后草稿还留在输入框里。
// 根因：`KEY_DOWN_COMMAND` 的 handler 永远返回 false —— 只 `preventDefault()` 拦不住 Lexical
// 在 `COMMAND_PRIORITY_EDITOR` 上的默认快捷键（Enter → `KEY_ENTER_COMMAND` → `PlainTextPlugin`
// 的 `INSERT_LINE_BREAK_COMMAND` 在光标处插换行）；文档一变，`clearIfMatches` 就对不上草稿了。
//
// 判据：onKey 返回 true ⇒ `dispatchCommand` 提前返回（低优先级的默认快捷键不跑）；
// 返回 false ⇒ 照常放行（Shift+Enter 换行等还要靠它）。

import { COMMAND_PRIORITY_LOW, KEY_DOWN_COMMAND, createEditor } from 'lexical';
import { describe, expect, it } from 'vitest';

import { registerComposerKeyDown } from '../src/composer-editor';

/** 只带 onKey 会用到的字段的原生事件（node 环境没有真 KeyboardEvent） */
function keyEvent(key: string, overrides: { shiftKey?: boolean; isComposing?: boolean } = {}): KeyboardEvent {
    return {
        key,
        shiftKey: overrides.shiftKey === true,
        isComposing: overrides.isComposing === true,
        preventDefault: () => undefined,
    } as unknown as KeyboardEvent;
}

function editorWithDefaults(): { editor: ReturnType<typeof createEditor>; defaultRuns: () => number } {
    const editor = createEditor({ namespace: 'composer-keydown-test', onError: (error: Error) => {
        throw error;
    } });
    let runs = 0;
    // 模拟 Lexical 自己的默认快捷键（真实是 `$handleKeyDown`，EDITOR 优先级；
    // 这里放 LOW：比我们的 HIGH 低、又比编辑器自带的 EDITOR 监听先跑到）
    editor.registerCommand(
        KEY_DOWN_COMMAND,
        () => {
            runs += 1;
            return false;
        },
        COMMAND_PRIORITY_LOW,
    );
    return { editor, defaultRuns: () => runs };
}

describe('registerComposerKeyDown', () => {
    it('onKey 返回 true ⇒ 吃掉命令：默认快捷键（会插换行的那条）不再跑', () => {
        const { editor, defaultRuns } = editorWithDefaults();
        registerComposerKeyDown(editor, (event) => event.key === 'Enter');
        const consumed = editor.dispatchCommand(KEY_DOWN_COMMAND, keyEvent('Enter'));
        expect(consumed).toBe(true);
        expect(defaultRuns()).toBe(0);
    });

    it('onKey 返回 false ⇒ 放行：默认快捷键照常跑（Shift+Enter 换行等）', () => {
        const { editor, defaultRuns } = editorWithDefaults();
        registerComposerKeyDown(editor, () => false);
        editor.dispatchCommand(KEY_DOWN_COMMAND, keyEvent('Enter', { shiftKey: true }));
        expect(defaultRuns()).toBe(1);
    });

    it('IME 组合态不拦截（交给输入法上屏）', () => {
        const { editor, defaultRuns } = editorWithDefaults();
        registerComposerKeyDown(editor, (event) => event.isComposing !== true);
        editor.dispatchCommand(KEY_DOWN_COMMAND, keyEvent('Enter', { isComposing: true }));
        expect(defaultRuns()).toBe(1);
    });
});
