import * as React from 'react';

import { useEnterSubmit } from '@diy-agent/agent-ui';
import { Button, Input } from '@diy-agent/ui-shadcn';

import { chatTitle, type Chat } from '../model';
import { dialogOwner, useDraftForm } from '../drafts';
import { diy } from '../store';
import { ModelPicker } from './ModelPicker';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@diy-agent/ui-shadcn';

/**
 * 弹窗外壳 = shadcn `Dialog` 的薄适配层（2026-11-23 换掉自建实现）。
 *
 * 自建版只有「遮罩点击 + document 上的 Esc」，缺 focus trap / `role=dialog` /
 * `aria-modal` / 初始焦点 / 关闭后焦点还原 / 滚动锁；Esc 挂 document 还会在
 * 嵌套弹窗时一次把外层一起关掉。这些现在全由 Base UI 的 Dialog 原语负责。
 *
 * 保留 `Modal` 这个名字与签名，让 5 个业务弹窗（新建项目 / 新建任务 / 删除确认 /
 * 加成员 / 模型与设置）零改动。`size` 默认 md；`wide` 留给需要多条表格列的弹窗。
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

/** 目录名 → dir bot 名（路径末段；没有就用「项目」） */
function projectNameOfDir(dir: string): string {
    const trimmed = dir.replace(/[\\/]+$/, '');
    const base = trimmed.split(/[\\/]/).pop() ?? '';
    return base.trim() === '' ? '项目' : base.trim();
}

export function CreateProjectDialog({
    onClose,
    onSubmit,
}: {
    onClose: () => void;
    onSubmit: (input: { name: string; dir: string }) => void | Promise<void>;
}) {
    // 2026-12-28 u70：不再手输项目名 / 目录 —— 打开即弹系统目录选择器，选完直接建
    const [phase, setPhase] = React.useState<'picking' | 'submitting' | 'error'>('picking');
    const [error, setError] = React.useState<string | null>(null);
    const startedRef = React.useRef(false);
    const ticketRef = React.useRef(0);

    const pick = React.useCallback(async (): Promise<void> => {
        const ticket = ++ticketRef.current;
        setPhase('picking');
        setError(null);
        try {
            const picked = await diy.projects.pickDirectory('选择目录（新建 dir bot）');
            if (ticket !== ticketRef.current) return;
            if (picked.dir === null || picked.dir === '') {
                setError(
                    picked.reason === 'unsupported' || picked.reason === 'cancelled'
                        ? picked.reason === 'unsupported'
                            ? '当前环境不支持系统目录选择器'
                            : '没有选择目录'
                        : `选择目录失败：${picked.reason ?? '未知原因'}`,
                );
                setPhase('error');
                return;
            }
            const dir = picked.dir;
            setPhase('submitting');
            await onSubmit({ name: projectNameOfDir(dir), dir });
            if (ticket === ticketRef.current) onClose();
        } catch (cause: unknown) {
            if (ticket !== ticketRef.current) return;
            setError(cause instanceof Error ? cause.message : String(cause));
            setPhase('error');
        }
    }, [onClose, onSubmit]);

    React.useEffect(() => {
        if (startedRef.current) return;
        startedRef.current = true;
        void pick();
        return () => {
            ticketRef.current += 1;
        };
    }, [pick]);

    return (
        <Modal title="选择目录新建 dir bot" onClose={onClose}>
            <div className="space-y-3 text-sm" data-create-project>
                {phase === 'picking' ? (
                    <p className="text-muted-foreground">正在打开系统目录选择器…（在弹窗里选一个文件夹，选完直接创建）</p>
                ) : phase === 'submitting' ? (
                    <p className="text-muted-foreground">正在创建 dir bot…</p>
                ) : (
                    <p className="rounded-lg border border-destructive/40 px-2 py-1.5 text-xs text-destructive" data-create-project-error>
                        {error ?? '创建失败'}
                    </p>
                )}
            </div>
            <div className="mt-4 flex justify-end gap-2">
                <Button
                    variant="outline"
                    size="lg"
                    onClick={() => {
                        ticketRef.current += 1;
                        onClose();
                    }}
                >
                    取消
                </Button>
                <Button
                    variant="default"
                    size="lg"
                    disabled={phase === 'picking' || phase === 'submitting'}
                    data-create-project-repick
                    onClick={() => void pick()}
                >
                    重新选择目录
                </Button>
            </div>
        </Modal>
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
export function CreateTaskDialog({
    project,
    suggestedName,
    onClose,
    onSubmit,
}: {
    project: Chat;
    suggestedName: string;
    onClose: () => void;
    /** 成功才 resolve：失败时草稿要留着（见 submit） */
    onSubmit: (input: { name: string }) => void | Promise<void>;
}) {
    const form = useDraftForm(dialogOwner('create-task', project.id), 'create-task', { name: suggestedName });
    const name = form.value.name;
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    // 标题就是描述（2026-11-22）：不再有「任务名 + 可选描述」两栏 —— 建任务时写的那句
    // 就是它的标题，也是它在侧栏/项目树里显示的那句。长内容留给建成后的正文。
    const submit = (): void => {
        if (name.trim() === '' || busy) return;
        setBusy(true);
        setError(null);
        const submitted = form.value;
        void Promise.resolve(onSubmit({ name: name.trim() }))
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
                <Button disabled={name.trim() === '' || busy} onClick={submit} variant="default" size="lg">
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
