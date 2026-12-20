// tools/mounts.ts —— 可挂载上下文资源（u17）：bot 自己能列 / 挂 / 卸。
//
// 为什么给 bot 工具：u15 的挂载层原本只由用户入口（`/skill:<名>`）驱动；bot 要按自己的判断
// 挂资源（技能或其他 `namespace:key`）时不能靠猜 id —— 先 `mount_list` 看可挂什么，
// 再 `mount`；被挂的项作为 `vars.mounts` 的单元在下一步增量投递，卸载同理落 null。
//
// 可挂清单 = 宿主注册的 namespace 里的条目（`skill` = catalog 里的技能）；
// 挂载层自己拒绝非法 id / 未注册 namespace / 清单里没有的 key，并带原因回来。

import { tool } from 'ai';
import { z } from 'zod';

import type { MountHost } from '@diy-agent/agent-tools-contracts';

export function mountTools(host: MountHost) {
    const mount = tool({
        description:
            '**何时用**：要把一份现成的上下文资源挂进自己上下文时（如技能 `skill:<名>`，或别的 `namespace:key`）—— ' +
            '先 `mount_list` 看可挂什么，再用返回的 id 调它。挂载后内容作为 `vars.mounts` 的一个单元在下一步投递进来，' +
            '**不用自己拼路径读文件**；已挂过的再挂幂等。',
        inputSchema: z.object({
            id: z.string().min(1).describe('挂载 id：`namespace:key`（从 `mount_list` 的返回里取，别猜）'),
        }),
        execute: async ({ id }) => {
            const res = host.mount(id);
            return res.ok
                ? { ok: true as const, id, mounted: host.mounted() }
                : {
                      ok: false as const,
                      id,
                      error: res.reason ?? '挂载失败',
                      candidates: host.list().slice(0, 40).map((item) => item.id),
                  };
        },
    });
    const unmount = tool({
        description:
            '**何时用**：某个已挂资源不再需要（用完 / 换另一个）时从上下文卸掉：从 `vars.mounts` 摘掉，下一步增量落 `null`。' +
            '不知道挂过什么先 `mount_list({ mountedOnly: true })`。',
        inputSchema: z.object({
            id: z.string().min(1).describe('要卸的挂载 id：`namespace:key`'),
        }),
        execute: async ({ id }) => {
            const res = host.unmount(id);
            return res.ok
                ? { ok: true as const, id, mounted: host.mounted() }
                : { ok: false as const, id, error: res.reason ?? '卸载失败', mounted: host.mounted() };
        },
    });
    const mount_list = tool({
        description:
            '**何时用**：要挂资源（技能等）之前先调它看**可挂什么**（别猜 id）；也可看当前已挂了什么。' +
            '返回 `items`（id / namespace / key / 一句说明 / mounted）与 `mounted`（已挂的 id）。',
        inputSchema: z.object({
            namespace: z.string().optional().describe('只看某个命名空间（缺省全部；如 `skill`）'),
            mountedOnly: z.boolean().optional().describe('只看当前已挂的'),
        }),
        execute: async ({ namespace, mountedOnly }) => {
            const all = host.list();
            let items = all;
            if (namespace !== undefined) items = items.filter((item) => item.namespace === namespace);
            if (mountedOnly === true) items = items.filter((item) => item.mounted);
            return {
                ok: true as const,
                namespaces: [...new Set(all.map((item) => item.namespace))].sort(),
                items: items.slice(0, 200).map((item) => ({
                    id: item.id,
                    namespace: item.namespace,
                    key: item.key,
                    ...(item.desc === undefined ? {} : { desc: item.desc }),
                    mounted: item.mounted,
                })),
                mounted: host.mounted(),
            };
        },
    });
    return { mount, unmount, mount_list };
}
