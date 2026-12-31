import * as React from 'react';

import { useEnterSubmit } from '@diy-agent/agent-ui';
import { Button, Input } from '@diy-agent/ui-shadcn';

import { chatTitle, type Chat } from '../model';
import { dialogOwner, useDraftForm } from '../drafts';
import { ModelPicker } from './ModelPicker';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@diy-agent/ui-shadcn';

/**
 * 弹窗外壳 = shadcn `Dialog` 的薄适配层（2026-11-23 换掉自建实现）。
 *
 * 自建版只有「遮罩点击 + document 上的 Esc」，缺 focus trap / `role=dialog` /
 * `aria-modal` / 初始焦点 / 关闭后焦点还原 / 滚动锁；Esc 挂 document 还会在
 * 嵌套弹窗时一次把外层一起关掉。这些现在全由 Base UI 的 Dialog 原语负责。
 *
 * 保留 `Modal` 这个名字与签名，让业务弹窗（新建任务 / 删除确认 / 模型与设置）
 * 零改动。`size` 默认 md；`wide` 留给需要多条表格列的弹窗。
 */
export function Modal({
    title,
    children,
    onClose,
    size = 'md',
}: {
    title: string;
    children: React.ReactNode;
    onClose: () => void;
    size?: 'md' | 'wide';
}) {
    return (
        <Dialog
            open
            onOpenChange={(next) => {
                if (!next) onClose();
            }}
        >
            <DialogContent className={size === 'wide' ? 'sm:max-w-3xl' : 'sm:max-w-md'}>
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                </DialogHeader>
                {children}
            </DialogContent>
        </Dialog>
    );
}

/**
 * 新建任务。
 *
 * 标题进草稿（本表单唯一的一根输入；误关一次就白写）。草稿 owner 是
 * `dlg:create-task:<projectId>`（synthetic scope，7 天 TTL，删项目时一起清）。
 * 默认名 `suggestedName` 只在没有草稿时当初始值 —— 用户打了一半的标题优先。
 * 提交成功 / 明确取消才清，点外面或 Esc 关掉保留（那是误关）。
 */
export type WorkItemDraft = { workitem: string; priority: 'P0' | 'P1' | 'P2' | 'P3' };

const WORK_ITEM_LINE = /^(P[0-3])\s+(.+)$/;

/**
 * 「新建任务」里的 WorkItem 文本框：一行一条，**必须带优先级**（2026-12-31 Work #311）。
 * 格式：`P0-P3` + 空格 + 内容（例：`P1 修导航聚焦`）。不合格的行单独返回给界面提示。
 */
export function parseWorkItemLines(text: string): { items: WorkItemDraft[]; invalid: string[] } {
    const items: WorkItemDraft[] = [];
    const invalid: string[] = [];
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (line === '') continue;
        const matched = WORK_ITEM_LINE.exec(line);
        const content = matched?.[2]?.trim() ?? '';
        if (matched === null || content === '') {
            invalid.push(line);
            continue;
        }
        items.push({ workitem: content, priority: matched[1] as WorkItemDraft['priority'] });
    }
    return { items, invalid };
}

export function CreateWorkDialog({
    project,
    suggestedName,
    onClose,
    onSubmit,
}: {
    project: Chat;
    suggestedName: string;
    onClose: () => void;
    /** 成功才 resolve：失败时草稿要留着（见 submit） */
    onSubmit: (input: { name: string; workItems: WorkItemDraft[] }) => void | Promise<void>;
}) {
    const form = useDraftForm(dialogOwner('create-task', project.id), 'create-task', {
        name: suggestedName,
        workItems: '',
    });
    const name = form.value.name;
    // 建 Work 必须带 WorkItem（2026-12-30）+ 每条必须带优先级（2026-12-31 Work #311）：一行一条
    const parsed = parseWorkItemLines(form.value.workItems);
    const workItems = parsed.items;
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    // 标题就是描述（2026-11-22）：不再有「任务名 + 可选描述」两栏 —— 建任务时写的那句
    // 就是它的标题，也是它在侧栏/项目树里显示的那句。长内容留给建成后的正文。
    const submit = (): void => {
        if (name.trim() === '' || workItems.length === 0 || parsed.invalid.length > 0 || busy) return;
        setBusy(true);
        setError(null);
        const submitted = form.value;
        void Promise.resolve(onSubmit({ name: name.trim(), workItems }))
            .then(() => {
                form.clearIfMatches(submitted);
                onClose();
            })
            .catch(() => {
                setError('创建失败');
                setBusy(false);
            });
    };
    // Enter 提交；IME 组合态（中文选词上屏）的回车不触发 —— 否则拼音打完按回车就把任务建出来了
    const enterSubmit = useEnterSubmit({ onSubmit: submit });

    return (
        <Modal title={`在「${chatTitle(project)}」下新建任务`} onClose={onClose}>
            <div className="space-y-3 text-sm">
                <label className="block">
                    <span className="mb-1 block text-xs text-muted-foreground">任务名（一句话：这个任务要做什么）</span>
                    <Input
                        autoFocus
                        value={name}
                        onChange={(event) => form.update({ name: event.target.value })}
                        onFocus={(event) => event.currentTarget.select()}
                        {...enterSubmit}
                        placeholder="要做到什么程度算完成…"
                        className="w-full rounded-lg border bg-card px-2 py-1.5 outline-none"
                    />
                </label>
                <label className="block">
                    <span className="mb-1 block text-xs text-muted-foreground">
                        WorkItem（一行一条，**每行以优先级开头**：`P0`–`P3` + 空格 + 内容；至少 1 条）
                    </span>
                    <textarea
                        value={form.value.workItems}
                        onChange={(event) => form.update({ workItems: event.target.value })}
                        rows={3}
                        placeholder={"P1 做第一件事\nP2 做第二件事"}
                        className="w-full rounded-lg border bg-card px-2 py-1.5 text-sm outline-none"
                    />
                    {parsed.invalid.length > 0 ? (
                        <span className="mt-1 block text-xs text-destructive">
                            这些行缺优先级（格式：P0-P3 + 空格 + 内容）：{parsed.invalid.join(' / ')}
                        </span>
                    ) : null}
                </label>
                {error !== null && (
                    <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs">
                        {error}
                    </p>
                )}
                <p className="rounded-lg border border-dashed px-2 py-1.5 text-xs text-muted-foreground">
                    会自动建一个同名任务 bot；状态默认 open，点名字前的状态图标改成
                    closed，它就从项目树挪进「历史任务」。
                </p>
            </div>
            <div className="mt-4 flex justify-end gap-2">
                <Button
                    variant="outline"
                    size="lg"
                    onClick={() => {
                        form.clear();
                        onClose();
                    }}
                >
                    取消
                </Button>
                <Button
                    disabled={name.trim() === '' || workItems.length === 0 || parsed.invalid.length > 0 || busy}
                    onClick={submit}
                    variant="default"
                    size="lg"
                >
                    创建
                </Button>
            </div>
        </Modal>
    );
}

/** 删除确认（硬删，不可撤销）：项目要报出会连带几个任务 */
export function ConfirmDeleteDialog({
    chat,
    taskCount,
    onClose,
    onConfirm,
}: {
    chat: Chat;
    taskCount: number;
    onClose: () => void;
    onConfirm: () => void;
}) {
    const isProject = chat.type === 'project';
    return (
        <Modal title={`删除${isProject ? '项目' : '任务'}「${chatTitle(chat)}」`} onClose={onClose}>
            <div className="space-y-2 text-sm">
                <p>
                    会删掉这个{isProject ? '项目' : '任务'}的对话记录、成员关系和会话快照，
                    <span className="font-medium">不可撤销</span>。
                </p>
                {isProject && (
                    <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs">
                        它下面的 {taskCount} 个任务会一起删掉。
                    </p>
                )}
                <p className="text-xs text-muted-foreground">
                    专属 bot 一并清掉；被其他容器借用的 bot 不动。仓库里的文件不删。
                </p>
            </div>
            <div className="mt-4 flex justify-end gap-2">
                <Button variant="outline" size="lg" onClick={onClose}>
                    取消
                </Button>
                <Button
                    variant="destructive"
                    size="lg"
                    onClick={() => {
                        onConfirm();
                        onClose();
                    }}
                >
                    删除
                </Button>
            </div>
        </Modal>
    );
}

export function ModelDialog({
    title,
    value,
    onChange,
    onClose,
}: {
    title: string;
    value: string;
    onChange: (key: string) => void;
    onClose: () => void;
}) {
    return (
        <Modal title={title} onClose={onClose}>
            <ModelPicker value={value} onChange={onChange} />
            <div className="mt-4 flex justify-end">
                <Button variant="outline" size="lg" onClick={onClose}>
                    完成
                </Button>
            </div>
        </Modal>
    );
}

export function SettingsDialog({
    defaultModelKey,
    onChangeDefault,
    onClose,
}: {
    defaultModelKey: string;
    onChangeDefault: (key: string) => void;
    onClose: () => void;
}) {
    return (
        <Modal title="模型设置" onClose={onClose}>
            <div className="space-y-3 text-sm">
                <div>
                    <div className="mb-1 text-xs text-muted-foreground">默认模型（新建任务 / 项目 / bot 都继承它）</div>
                    <ModelPicker value={defaultModelKey} onChange={onChangeDefault} />
                </div>

                <div className="rounded-lg border border-dashed p-2 text-xs leading-relaxed text-muted-foreground">
                    <p className="mb-1 font-medium text-foreground">当前目录（照 diy 的 provider 结构）</p>
                    <p>
                        provider = 端点 + 账户列表 + 模型目录；key = <code>account@provider/model</code>。
                    </p>
                    <p>每个容器和 bot 都可以在头部单独覆盖模型；这里只改"新建容器"的默认值。</p>
                </div>
            </div>
            <div className="mt-4 flex justify-end">
                <Button variant="outline" size="lg" onClick={onClose}>
                    完成
                </Button>
            </div>
        </Modal>
    );
}
