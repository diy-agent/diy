// @vitest-environment happy-dom
// ledgerChange.test.tsx —— useLedgerChange：订房间事件里的 ledger.changed / ready 就回调（2026-12-20，u39）。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock('../src/store', () => ({ diy2: { watch: mocks.watch } }));

const { useLedgerChange } = await import('../src/useLedgerChange');

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function Probe({ onChange }: { onChange: () => void }): null {
    useLedgerChange('task-1', onChange);
    return null;
}

describe('useLedgerChange', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        mocks.watch.mockReset();
    });

    afterEach(() => {
        try {
            act(() => root.unmount());
        } catch {
            /* 用例里已卸载过 */
        }
        container.remove();
    });

    it('ledger.changed / ready 触发 onChange；别的 kind 不触发；卸载退订', () => {
        let listener: ((event: { kind: string }) => void) | undefined;
        const unsubscribe = vi.fn();
        mocks.watch.mockImplementation((_chatId: string, cb: (event: { kind: string }) => void) => {
            listener = cb;
            return unsubscribe;
        });
        const onChange = vi.fn();
        act(() => root.render(<Probe onChange={onChange} />));
        expect(mocks.watch).toHaveBeenCalledWith('task-1', expect.any(Function));
        act(() => listener?.({ kind: 'item' }));
        expect(onChange).not.toHaveBeenCalled();
        act(() => listener?.({ kind: 'ledger.changed' }));
        expect(onChange).toHaveBeenCalledTimes(1);
        act(() => listener?.({ kind: 'ready' }));
        expect(onChange).toHaveBeenCalledTimes(2);
        act(() => root.unmount());
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
});
