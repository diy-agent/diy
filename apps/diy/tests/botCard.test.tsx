// @vitest-environment happy-dom
// botCard.test.tsx —— Work 卡（BotCard）的 #310 u3 / u4：
//   · u3：不再显示「缓存已过期 / 缓存剩余」label（缓存只在输入框底栏 CacheChip）；
//   · u4：模型名表示法与输入框底栏一致（同一个 modelKey → 同一个 middleTruncate 串，共用 ModelChipText）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    modelKey: 'main@tencent-tokenhub/deepseek-v4.1-flash-economy',
}));

vi.mock('@diy-agent/entity-chat', () => ({
    BotAvatar: () => null,
    ContextWindowArc: () => null,
    BOT_STATE_DASHED_RING: 'border border-dashed border-muted-foreground/70',
    useSessionModelOf: () => mocks.modelKey,
    useSessionWindowRatio: () => ({ ratio: undefined, tokens: undefined, windowTokens: undefined }),
    useStatusMotion: () => 'breathe',
    botStateMotionClass: () => '',
    botStatePings: () => false,
    windowRatioTitleOf: () => '',
}));

import { modelChipTextOf } from '@diy-agent/agent-ui-shadcn';

import { BotCard } from '../src/workbench/BotCard';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    mocks.modelKey = 'main@tencent-tokenhub/deepseek-v4.1-flash-economy';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

function render(): void {
    act(() => {
        root.render(
            <BotCard
                kind="worker"
                chatId="sess-1"
                name="worker"
                author={{ id: 'b1', name: 'worker', color: '', role: 'bot' }}
                running
                state="running"
            />,
        );
    });
}

describe('BotCard（#310 u3 / u4）', () => {
    it('u3：不画缓存剩余 / 缓存已过期 label（输入框底栏的 CacheChip 保留）', () => {
        render();
        expect(container.querySelector('[data-bot-cache]')).toBeNull();
        const text = container.textContent ?? '';
        expect(text).not.toContain('缓存');
        expect(text).not.toContain('过期');
    });

    it('u4：模型名与输入框底栏同一份表示法（前 8 后 8 中间省略），共用 ModelChipText', () => {
        render();
        const chip = container.querySelector('[data-bot-model]');
        expect(chip).not.toBeNull();
        // 与输入框底栏 ModelConfigChip 同一个串（同一份 modelChipTextOf）
        expect(chip?.textContent).toBe(modelChipTextOf(mocks.modelKey));
        expect(chip?.textContent).toBe('main@ten…-economy');
        expect(chip?.getAttribute('title')).toContain(mocks.modelKey);
    });

    it('模型 key 为空时不渲染模型 chip', () => {
        mocks.modelKey = '';
        render();
        expect(container.querySelector('[data-bot-model]')).toBeNull();
    });
});
