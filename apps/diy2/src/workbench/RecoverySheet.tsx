// RecoverySheet.tsx —— 启动恢复清单（2026-12-08）。
//
// 用户原话：「更好的方案是显示一个清单，让用户判断是否恢复启动前的运行中的对话」。
//
// 为什么是**清单**而不是自动恢复：`recover()` / `recoverActive()` 一进就真发指令
// （会动分支、会花配额），而那个房间的工作目录可能已经不在了、那次 run 的前提可能变了。
// 该不该接着推是**人的判断**，不该由进程启动那一刻替人做掉。
//
// 所以这一屏不阻塞启动（它是浮层，关掉就进工作台），只在**确实有东西可恢复**时才出现：
// 没有待恢复对象的实例（全新库 / 上次干净退出）什么都不弹。
//
// 三态：
//   · 关闭 —— 用户点「以后再说」或恢复完；本次进程内不再弹（`dismissed`）。
//   · 列表 —— 勾选的默认**全选**（最省事的路径是「接着上次继续」），
//             但每一条都能取消 —— 那正是这个界面存在的理由。
//   · 恢复中 —— 点「恢复」后逐条推进，失败的那条单独标出来（不是整体失败）。

import { Badge } from '@diy-agent/ui-shadcn';
import { Button } from '@diy-agent/ui-shadcn';
import { Checkbox } from '@diy-agent/ui-shadcn';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@diy-agent/ui-shadcn';
import { useCallback, useEffect, useState } from 'react';

import { diy2 } from '@diy-agent/entity-chat';

/** 一条「还有活在排队」的房间（服务端 `diy2.recovery.list`） */
interface RecoverableRoom {
    id: string;
    title: string;
    messages: number;
}

/** 一条还 `running` 的工作流 */
interface RecoverableRun {
    id: string;
    title: string;
    roomId: string | null;
    currentStage: string | null;
    updatedAt: number;
}

interface RecoveryList {
    rooms: RecoverableRoom[];
    runs: RecoverableRun[];
}

type Phase = 'loading' | 'idle' | 'running' | 'done';

/**
 * 启动恢复清单。挂在工作台壳上，自己决定要不要出现。
 *
 * 为什么不从入口传「要不要弹」：判据在服务端（库里有几条待恢复），而服务端装配
 * 不再碰房间（懒建）。让这个组件自己拉一次 `recovery.list` 是最省的 —— 没有待恢复对象时
 * 它就返回两个空数组，连浮层都不渲染。
 */
export function RecoverySheet() {
    const [phase, setPhase] = useState<Phase>('loading');
    const [data, setData] = useState<RecoveryList>({ rooms: [], runs: [] });
    /** 勾选状态：id → 选没选。缺省全选（见文件头） */
    const [checkedRooms, setCheckedRooms] = useState<Set<string>>(new Set());
    const [checkedRuns, setCheckedRuns] = useState<Set<string>>(new Set());
    /** 用户关掉了：本次进程内不再弹（`sessionStorage` 不参与 —— 刷新后是新的一轮） */
    const [dismissed, setDismissed] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void (async () => {
            try {
                const list = await diy2.recovery.list();
                if (cancelled) return;
                setData(list);
                // 缺省全选：最常见的选择是「接着上次继续」
                setCheckedRooms(new Set(list.rooms.map((room) => room.id)));
                setCheckedRuns(new Set(list.runs.map((run) => run.id)));
            } catch {
                // 拉不到就当没有可恢复的（不该为这个挡住工作台）
            } finally {
                if (!cancelled) setPhase('idle');
            }
        })();
        return () => {
            cancelled = true;
        };
    }, []);

    const total = data.rooms.length + data.runs.length;

    /*
     * ⚠️ 所有 hook 必须在这行**之前**。
     *
     * 第一版把 `if (...) return null` 写在了 `useCallback` 上面 —— 于是「有可恢复对象」
     * 与「没有」两次渲染的 hook 数量不同，React 直接抛 **error #310**（hooks 顺序变了），
     * 整个工作台白屏。实测就是这一条（lab 浏览器 console 里逮到的）。
     * 早退只放行「渲染决策」，不放行「跳过 hook」。
     */
    const submit = useCallback(async () => {
        setPhase('running');
        try {
            await diy2.recovery.run({
                rooms: [...checkedRooms],
                runs: [...checkedRuns],
            });
        } catch {
            // 单条失败在服务端已逐条兜住并记日志；这里不让它把浮层卡在「恢复中」
        } finally {
            setPhase('done');
            setDismissed(true);
        }
    }, [checkedRooms, checkedRuns]);

    /** 勾选 / 取消一条（rooms 与 runs 共用一份逻辑，只差作用在哪个 set 上） */
    const toggle = (set: Set<string>, id: string): Set<string> => {
        const next = new Set(set);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
    };

    // 拉取中 / 被关掉 / 没有可恢复的 —— 都不渲染（不占位、不弹空窗）
    if (dismissed || phase === 'loading' || (phase === 'idle' && total === 0)) return null;

    const selected = checkedRooms.size + checkedRuns.size;

    return (
        <Dialog open onOpenChange={(open) => (open ? undefined : setDismissed(true))}>
            <DialogContent className="max-w-lg">
                <DialogHeader>
                    <DialogTitle>上次还有没跑完的</DialogTitle>
                    <DialogDescription>
                        这些是上次退出时还挂在半路的东西。恢复会真的继续跑（会发指令、动分支、
                        花配额）—— 挑你要的，或者先跳过。
                    </DialogDescription>
                </DialogHeader>

                <div className="flex flex-col gap-3">
                    {data.rooms.length === 0 ? null : (
                        <section className="flex flex-col gap-2">
                            <h3 className="text-xs font-medium text-muted-foreground">还有消息没处理</h3>
                            {data.rooms.map((room) => (
                                <label key={room.id} className="flex items-center gap-2 text-sm">
                                    <Checkbox
                                        checked={checkedRooms.has(room.id)}
                                        onCheckedChange={() => setCheckedRooms(toggle(checkedRooms, room.id))}
                                    />
                                    <span className="truncate">{room.title}</span>
                                    <Badge variant="secondary">{room.messages} 条</Badge>
                                </label>
                            ))}
                        </section>
                    )}

                    {data.runs.length === 0 ? null : (
                        <section className="flex flex-col gap-2">
                            <h3 className="text-xs font-medium text-muted-foreground">还在跑的工作流</h3>
                            {data.runs.map((run) => (
                                <label key={run.id} className="flex items-center gap-2 text-sm">
                                    <Checkbox
                                        checked={checkedRuns.has(run.id)}
                                        onCheckedChange={() => setCheckedRuns(toggle(checkedRuns, run.id))}
                                    />
                                    <span className="truncate">{run.title}</span>
                                    {run.currentStage === null ? null : (
                                        <Badge variant="outline">{run.currentStage}</Badge>
                                    )}
                                </label>
                            ))}
                        </section>
                    )}
                </div>

                <DialogFooter>
                    <Button variant="ghost" onClick={() => setDismissed(true)}>
                        跳过
                    </Button>
                    <Button disabled={phase === 'running' || selected === 0} onClick={() => void submit()}>
                        {phase === 'running' ? '恢复中…' : `恢复选中的 ${String(selected)} 项`}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
