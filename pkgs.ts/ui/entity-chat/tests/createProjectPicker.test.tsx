// @vitest-environment happy-dom
// createProjectPicker.test.tsx —— 点「新建项目」直接弹系统目录选择器，不再多一层自己的弹窗（2026-12-29 u76）。
//
// 钉三件事：
//   ① 选完目录就创建（名字取路径末段），中间没有自己的 Modal；
//   ② 取消 = 静默无事发生（不创建、不报错）；
//   ③ 系统选择器不支持时把原因写进 state.error（走现有错误条），不乱创建。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const EMPTY_CATALOG = { providers: [], configured: true, modelConfigPath: '', snapshotMissing: false };

type Store = typeof import('../src/store');

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
});

afterEach(() => {
    if (root !== undefined) {
        act(() => root?.unmount());
        root = undefined;
    }
    container?.remove();
    container = undefined;
    vi.resetModules();
});

async function setup(picked: { dir: string | null; reason?: string }): Promise<{
    store: Store;
    calls: string[];
    created: Array<{ name: string; dir: string }>;
}> {
    const calls: string[] = [];
    const created: Array<{ name: string; dir: string }> = [];
    const store = await import('../src/store');
    store.setDiyClient({
        chat: { list: async () => [], bots: async () => [] },
        works: {
            list: async () => ({ works: [] }),
            update: async () => ({}),
            create: async () => ({}),
            remove: async () => ({}),
        },
        projects: {
            create: async (input: { name: string; dir: string }) => {
                calls.push('create');
                created.push(input);
                return { id: 'proj:1', type: 'project', name: input.name, dir: input.dir, botIds: [] };
            },
            update: async () => ({}),
            remove: async () => ({}),
            pickDirectory: async () => {
                calls.push('pick');
                return picked;
            },
        },
        models: { list: async () => EMPTY_CATALOG },
        drafts: {
            list: async () => ({ drafts: [] }),
            put: async () => ({ updatedAt: 0 }),
            remove: async () => ({}),
        },
    } as never);
    return { store, calls, created };
}

/** 挂一个探针读 state.error（useError 是 hook，测试里用它拿当前值） */
async function mountErrorProbe(store: Store): Promise<() => string | undefined> {
    let seen: string | undefined;
    function Probe(): null {
        seen = store.useError();
        return null;
    }
    root = createRoot(container as HTMLDivElement);
    await act(async () => {
        root?.render(<Probe />);
    });
    return () => seen;
}

describe('createProjectFromPicker', () => {
    it('选中目录直接创建（名字取路径末段）', async () => {
        const { store, calls, created } = await setup({ dir: '/Users/me/repos/my-repo' });
        const errorOf = await mountErrorProbe(store);

        await act(async () => {
            await store.actions.createProjectFromPicker();
        });

        expect(calls).toEqual(['pick', 'create']);
        expect(created).toEqual([{ name: 'my-repo', dir: '/Users/me/repos/my-repo' }]);
        expect(errorOf()).toBeUndefined();
    });

    it('取消选择：什么也不做，也不报错', async () => {
        const { store, calls, created } = await setup({ dir: null, reason: 'cancelled' });
        const errorOf = await mountErrorProbe(store);

        await act(async () => {
            await store.actions.createProjectFromPicker();
        });

        expect(calls).toEqual(['pick']);
        expect(created).toEqual([]);
        expect(errorOf()).toBeUndefined();
    });

    it('不支持系统选择器：写 state.error，不创建', async () => {
        const { store, calls, created } = await setup({ dir: null, reason: 'unsupported' });
        const errorOf = await mountErrorProbe(store);

        await act(async () => {
            await store.actions.createProjectFromPicker();
        });

        expect(calls).toEqual(['pick']);
        expect(created).toEqual([]);
        expect(errorOf()).toBe('当前环境不支持系统目录选择器');
    });

    it('点「新建项目」不渲染自己的弹窗（直接调 pickDirectory）', async () => {
        const { store } = await setup({ dir: '/tmp/proj' });
        const { useChatDialogs } = await import('../src/useChatDialogs');

        let openProject: (() => void) | undefined;
        function Harness() {
            const dialogs = useChatDialogs();
            openProject = dialogs.openProject;
            return <>{dialogs.element}</>;
        }

        root = createRoot(container as HTMLDivElement);
        await act(async () => {
            root?.render(<Harness />);
        });

        expect(document.querySelector('[role="dialog"]')).toBeNull();

        await act(async () => {
            openProject?.();
            // 等 pickDirectory → createProject → openEntity 的微任务走完
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
});
