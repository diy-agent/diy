// @vitest-environment happy-dom
// skillsRefresh.test.tsx —— useSkills 热更新（u79）：
// 订阅房间事件 `skills.changed` / 重连 `ready` 就重拉 skills.list，不用刷新页面。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ watch: vi.fn(), list: vi.fn() }));
vi.mock('../src/store', () => ({
    diy2: { watch: mocks.watch, skills: { list: mocks.list } },
    skillCommand: (name: string) => `/skill:${name} `,
}));

const { clearSkillsCache, useSkills } = await import('../src/skills');

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function row(name: string): {
    name: string;
    desc: string;
    source: string;
    path: string;
    userInvocable: boolean;
} {
    return { name, desc: `${name} 说明`, source: 'global', path: `/skills/${name}/SKILL.md`, userInvocable: true };
}

function Probe({ chatId }: { chatId: string }) {
    const skills = useSkills(chatId);
    return <span>{skills.map((skill) => skill.name).join(',')}</span>;
}

describe('useSkills 热更新', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        clearSkillsCache();
        mocks.watch.mockReset();
        mocks.list.mockReset();
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        try {
            act(() => root.unmount());
        } catch {
            /* 用例里已卸载过 */
        }
        container.remove();
    });

    it('挂载先拉一次；skills.changed / ready 再拉并更新清单；卸载退订', async () => {
        let listener: ((event: { kind: string }) => void) | undefined;
        const unsubscribe = vi.fn();
        mocks.watch.mockImplementation((_chatId: string, cb: (event: { kind: string }) => void) => {
            listener = cb;
            return unsubscribe;
        });
        mocks.list.mockResolvedValueOnce({ rows: [row('old')] });
        mocks.list.mockResolvedValueOnce({ rows: [row('old'), row('renamed')] });

        await act(async () => root.render(<Probe chatId="chat-1" />));
        expect(mocks.list).toHaveBeenCalledWith({ chatId: 'chat-1' });
        expect(container.textContent).toBe('old');
        expect(mocks.watch).toHaveBeenCalledWith('chat-1', expect.any(Function));

        // 别的 kind 不重拉
        await act(async () => listener?.({ kind: 'item' }));
        expect(mocks.list).toHaveBeenCalledTimes(1);

        // 技能清单变了 → 重拉并画新清单
        await act(async () => listener?.({ kind: 'skills.changed' }));
        expect(mocks.list).toHaveBeenCalledTimes(2);
        expect(container.textContent).toBe('old,renamed');

        // 重连 ready 也补拉（重拉失败保留旧清单由 mock 缺省给出旧值验证不到，这里只数次数）
        mocks.list.mockResolvedValueOnce({ rows: [row('old'), row('renamed')] });
        await act(async () => listener?.({ kind: 'ready' }));
        expect(mocks.list).toHaveBeenCalledTimes(3);

        act(() => root.unmount());
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('拉取失败不摆烂：退避重试，成功后清单出来（刷新页面不是唯一出路）', async () => {
        vi.useFakeTimers();
        try {
            mocks.watch.mockImplementation(() => () => undefined);
            mocks.list.mockRejectedValueOnce(new Error('rpc down'));
            mocks.list.mockResolvedValueOnce({ rows: [row('healed')] });

            await act(async () => root.render(<Probe chatId="chat-2" />));
            expect(container.textContent).toBe('');
            expect(mocks.list).toHaveBeenCalledTimes(1);

            await act(async () => {
                await vi.advanceTimersByTimeAsync(1_000);
            });
            expect(mocks.list).toHaveBeenCalledTimes(2);
            expect(container.textContent).toBe('healed');
        } finally {
            vi.useRealTimers();
        }
    });
});
