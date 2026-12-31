// useChatDialogs.tsx —— 「新建项目 / 新建任务 / 设置 / 删房间 / 换模型」这一组弹窗。
//
// 「加成员」不在这里了（2026-11-24 角色改成类型级）：成员是派生的，没有「拉一个人进这间房」，
// 那是设置页「角色」那一段的事（房间头的「角色」按钮导航过去，见 App.tsx 的 onManageRoles）。
//
// 为什么抽成 hook：这些弹窗**挂在哪由宿主决定**。整页 App 挂在根上，工作台挂在骨架
// 外面 —— 两边的状态与动作都只来自 store（`chats` / `selected` /
// `actions`），所以一份实现、两个宿主各调一次：
//
//     const dialogs = useChatDialogs();
//     <Sidebar onCreateProject={dialogs.openProject} … />
//     {dialogs.element}
//
// 不抽的代价：工作台想用真侧栏，就得把这一整套状态再抄一遍 —— 两份必然走散（抄的那份
// 迟早漏掉「建任务时记住在哪个项目下」这类细节）。

import * as React from 'react';

import { ConfirmDeleteDialog, CreateWorkDialog, SettingsDialog } from './components/Dialogs';
import type { Chat } from './model';
import { actions, useDefaultModelKey, useChats, useWorks } from './store';

type Dialog =
    | null
    | { kind: 'settings' }
    | { kind: 'task'; projectId: string }
    | { kind: 'delete'; chatId: string };

export interface Dialogs {
    /** 弹窗集合（自身不渲染任何壳：宿主决定挂在 DOM 的哪里） */
    element: React.ReactElement;
    openProject: () => void;
    /** 在指定项目下建任务（侧栏项目行的「+」用它） */
    openWork: (projectId: string) => void;
    openSettings: () => void;
    requestDelete: (chat: Chat) => void;
}

/**
 * 六个动作全部 `useCallback` 且依赖为空：侧栏把它们放进 `useMemo` 的 `host` 再传给每一行，
 * 每次渲染新建一个函数，行上的 `React.memo` 就永远拦不住（props 比不等）。
 */
export function useChatDialogs(): Dialogs {
    const chats = useChats();
    const works = useWorks();
    const defaultModelKey = useDefaultModelKey();
    const [dialog, setDialog] = React.useState<Dialog>(null);

    // 新建项目不再开自己的弹窗：点一下直接弹系统目录选择器，选完就建（2026-12-29 u76）。
    // 系统选择器开着时挡住连点（否则会弹两层）。
    const pickingRef = React.useRef(false);
    const openProject = React.useCallback(() => {
        if (pickingRef.current) return;
        pickingRef.current = true;
        void actions.createProjectFromPicker().finally(() => {
            pickingRef.current = false;
        });
    }, []);
    const openWork = React.useCallback((projectId: string) => setDialog({ kind: 'task', projectId }), []);
    const openSettings = React.useCallback(() => setDialog({ kind: 'settings' }), []);
    const requestDelete = React.useCallback((target: Chat) => setDialog({ kind: 'delete', chatId: target.id }), []);

    const workProject = dialog?.kind === 'task' ? chats.find((item) => item.id === dialog.projectId) : undefined;
    const deleteTarget =
        dialog?.kind === 'delete'
            ? (chats.find((item) => item.id === dialog.chatId) ?? works.find((item) => item.id === dialog.chatId))
            : undefined;

    const element = (
        <>
            {dialog?.kind === 'task' && workProject !== undefined && (
                <CreateWorkDialog
                    project={workProject}
                    suggestedName={`新任务 ${works.filter((item) => item.projectId === dialog.projectId).length + 1}`}
                    onClose={() => setDialog(null)}
                    // 不 void：对话框要等"建成了"才关（失败留在对话框里重试）
                    onSubmit={(input) => actions.createWork(dialog.projectId, input.name, input.workItems)}
                />
            )}
            {dialog?.kind === 'delete' && deleteTarget !== undefined && (
                <ConfirmDeleteDialog
                    chat={deleteTarget}
                    taskCount={works.filter((item) => item.projectId === dialog.chatId).length}
                    onClose={() => setDialog(null)}
                    onConfirm={() => void actions.deleteChat(dialog.chatId)}
                />
            )}
            {dialog?.kind === 'settings' && (
                <SettingsDialog
                    defaultModelKey={defaultModelKey}
                    onChangeDefault={(key) => actions.setDefaultModel(key)}
                    onClose={() => setDialog(null)}
                />
            )}
        </>
    );

    return { element, openProject, openWork, openSettings, requestDelete };
}

/**
 * 宿主把 `useChatDialogs()` 的结果放进 context，深层 view（dock 的左栏 / 房间头）
 * 就不用一路透传。
 *
 * 为什么是 context 而不是模块单例：弹窗是 React 状态（哪个弹窗开着），单例没法参与渲染。
 */
const DialogsContext = React.createContext<Dialogs | null>(null);

export const DialogsProvider = DialogsContext.Provider;

export function useChatDialogsContext(): Dialogs {
    const value = React.useContext(DialogsContext);
    if (value === null) throw new Error('useChatDialogsContext 必须在 <DialogsProvider> 里调用');
    return value;
}
