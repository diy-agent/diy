// @vitest-environment happy-dom
// draftsForm.test.tsx —— 表单级草稿 useDraftForm（方案 B 泛化）。
//
// 判据：
//   1. 没草稿时 value = initial；update 局部改 → 草稿写进 `form:<formId>`（合并 initial 的其它字段）；
//   2. 服务端有草稿时，加载完显示草稿值（盖过 initial）；
//   3. clearIfMatches 只在值还对得上时清（提交成功后清）；不匹配时留着。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { drafts, useDraftForm, type DraftForm } from '../src/drafts';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type FormValue = { name: string; dir: string };

let container: HTMLDivElement;
let root: Root;
let holder: DraftForm<FormValue> | undefined;

function Probe({ owner, formId, initial }: { owner: string; formId: string; initial: FormValue }) {
    holder = useDraftForm(owner, formId, initial);
    return <span data-testid="value">{`${holder.value.name}|${holder.value.dir}`}</span>;
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    holder = undefined;
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

async function render(owner: string, formId: string, initial: FormValue): Promise<void> {
    await act(async () => {
        root.render(<Probe owner={owner} formId={formId} initial={initial} />);
        await Promise.resolve();
    });
}

describe('useDraftForm', () => {
    it('update 局部改：合并进草稿（field = form:<formId>），value 跟着变', async () => {
        const owner = 'page:form-test-1';
        await render(owner, 'demo', { name: '', dir: '/tmp' });
        expect(holder?.value).toEqual({ name: '', dir: '/tmp' });

        await act(async () => {
            holder?.update({ name: '写了一半' });
        });
        expect(holder?.value).toEqual({ name: '写了一半', dir: '/tmp' });
        expect(drafts.valueOf(owner, 'form:demo')).toEqual({ name: '写了一半', dir: '/tmp' });
    });

    it('服务端有草稿：加载后 value 用草稿盖过 initial', async () => {
        const owner = 'page:form-test-2';
        drafts.configure({
            list: async () => ({
                drafts: [{ field: 'form:demo', value: { name: '上次没填完', dir: '/old' }, updatedAt: 1 }],
            }),
            put: async () => ({ updatedAt: 2 }),
            remove: async () => ({}),
        });
        await render(owner, 'demo', { name: '', dir: '/tmp' });
        // ensure 是异步的：让微任务跑完
        await act(async () => {
            await Promise.resolve();
        });
        expect(holder?.value).toEqual({ name: '上次没填完', dir: '/old' });
    });

    it('clearIfMatches：提交成功后只清对得上那版', async () => {
        const owner = 'page:form-test-3';
        drafts.configure({
            list: async () => ({ drafts: [] }),
            put: async () => ({ updatedAt: 2 }),
            remove: async () => ({}),
        });
        await render(owner, 'demo', { name: '', dir: '' });
        await act(async () => {
            holder?.update({ name: '提交这一版' });
        });
        const submitted = { name: '提交这一版', dir: '' };
        await act(async () => {
            holder?.clearIfMatches({ name: '别的', dir: '' });
        });
        expect(drafts.valueOf(owner, 'form:demo')).toEqual(submitted);
        await act(async () => {
            holder?.clearIfMatches(submitted);
        });
        expect(drafts.valueOf(owner, 'form:demo')).toBeUndefined();
    });
});
