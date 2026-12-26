// DocsMountsCard.tsx —— 项目页「项目信息」里的「文档挂载」块（2026-12-22 批 10 / u22）。
//
// 挂载根 = 上下文 `vars.docs` 的顶层 key（挂载目录 → 递归 md 的 { size, desc } 文档树）。
// 真源是 `<项目目录>/.diy/mounts.yaml`（`mounts: [path...]`）；默认只挂项目 `docs`
// （不写进配置、删不掉）。增删走 RPC `docs.list / add / remove`（回整张挂载列表）。

import { diy2, pageOwner, useDraftForm } from '@diy-agent/entity-chat';
import type { DocMountInfo } from '@diy-agent/chat-transport-rpc';
import * as React from 'react';

import { Badge, Button, Input } from '@diy-agent/ui-shadcn';

export function DocsMountsCard({ projectId }: { projectId: string }) {
    const [mounts, setMounts] = React.useState<DocMountInfo[] | undefined>(undefined);
    // 路径输入框接草稿：写到一半刷新 / 误关还在（owner = page:docs:<projectId>）
    const form = useDraftForm(pageOwner(`docs:${projectId}`), 'add-path', { path: '' });
    const path = form.value.path;
    const [note, setNote] = React.useState<string | undefined>(undefined);
    const [busy, setBusy] = React.useState(false);

    const fail = (error: unknown): void => {
        setNote(error instanceof Error ? error.message : String(error));
    };

    React.useEffect(() => {
        let alive = true;
        void diy2.docs.list(projectId).then(
            (back) => {
                if (alive) setMounts(back.mounts);
            },
            (error: unknown) => {
                if (alive) fail(error);
            },
        );
        return () => {
            alive = false;
        };
    }, [projectId]);

    const add = (): void => {
        const trimmed = path.trim();
        if (trimmed === '' || busy) return;
        setBusy(true);
        setNote(undefined);
        void diy2.docs.add(projectId, trimmed).then(
            (back) => {
                setMounts(back.mounts);
                form.clearIfMatches(form.value);
                if (!back.added) setNote('已经在挂载列表里（或写的是默认 docs）');
            },
            fail,
        ).finally(() => setBusy(false));
    };

    const remove = (mountPath: string): void => {
        if (busy) return;
        setBusy(true);
        setNote(undefined);
        void diy2.docs.remove(projectId, mountPath).then(
            (back) => {
                setMounts(back.mounts);
                if (!back.removed) setNote('没删掉（默认 docs 不能删 / 配置里没有这条）');
            },
            fail,
        ).finally(() => setBusy(false));
    };

    return (
        <div className="wb-info">
            <div className="wb-info-title">文档挂载</div>
            {mounts === undefined ? (
                <div className="wb-empty">读取中…</div>
            ) : (
                <dl className="wb-kv">
                    {mounts.map((mount) => (
                        <div key={mount.path} className="wb-info-row">
                            <dt>
                                <code>{mount.path}</code>{' '}
                                {mount.isDefault ? <Badge variant="secondary">默认</Badge> : null}
                                {!mount.exists ? <Badge variant="outline">目录不存在</Badge> : null}
                            </dt>
                            <dd>
                                {mount.files} 篇
                                {mount.isDefault ? null : (
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={busy}
                                        onClick={() => remove(mount.path)}
                                    >
                                        移除
                                    </Button>
                                )}
                            </dd>
                        </div>
                    ))}
                </dl>
            )}
            <div className="flex items-center gap-1 pt-1">
                <Input
                    value={path}
                    placeholder="加目录：.diy/knowledge / ../x/docs / ~/notes"
                    onChange={(event) => form.update({ path: event.target.value })}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') add();
                    }}
                />
                <Button size="sm" variant="secondary" disabled={busy || path.trim() === ''} onClick={add}>
                    添加
                </Button>
            </div>
            {note === undefined ? null : <p className="wb-dim">{note}</p>}
            <p className="wb-dim">
                相对项目目录（也可绝对路径 / ~ 开头）；写进 <code>.diy/mounts.yaml</code>，下次请求的
                <code>vars.docs</code> 多一个根。
            </p>
        </div>
    );
}
