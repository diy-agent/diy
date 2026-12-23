// docs.ts —— 项目文档挂载（`diy2 docs list|add|remove`，2026-12-22 批 10）。
//
// 真源 = `<项目目录>/.diy/mounts.yaml`（`mounts: [path...]`）；默认只挂项目 `docs`
// （不写进配置）。上下文里的 `vars.docs` 就是这些挂载根目录的文档树（path + size + desc），
// 见 `@diy-agent/entity-runtime` 的 docs-mounts。
//
// 只读写本机文件（不连实例）：所以 handlers 直接内联，cwd 就是项目目录。

import { z } from 'zod';
import { RpcSchema } from '@diy-agent/rpc';
import { addDocMount, docMountInfos, removeDocMount } from '@diy-agent/entity-runtime';

const DocMountInfo = z.object({
    path: z.string(),
    key: z.string(),
    dir: z.string(),
    isDefault: z.boolean(),
    exists: z.boolean(),
    files: z.number(),
});

export const docsApi = RpcSchema.group({
    children: {
        docs: RpcSchema.group({
            desc:
                `项目文档挂载：把目录挂成上下文的文档树（\`vars.docs\`）。真源 = \`.diy/mounts.yaml\` 的 \`mounts: [path...]\`；` +
                `默认只挂项目 \`docs\`（不写进配置）。例：\`diy2 docs list\` / \`diy2 docs add .diy/knowledge\` / \`diy2 docs remove .diy/knowledge\``,
            children: {
                list: RpcSchema.unary({
                    desc: '列当前项目的挂载根（path / 目录 / 文档数 / 是否默认）',
                    input: {},
                    output: z.object({ mounts: z.array(DocMountInfo) }),
                }),
                add: RpcSchema.unary({
                    desc: '加一个挂载目录（写进 .diy/mounts.yaml）',
                    input: {
                        path: z.string().cliArg({
                            placeholder: '<path>',
                            desc: '要挂的目录（相对项目目录 / 绝对路径 / ~ 开头）',
                        }),
                    },
                    output: z.object({ added: z.boolean(), mounts: z.array(DocMountInfo) }),
                }),
                remove: RpcSchema.unary({
                    desc: '删一个自定义挂载目录（默认 docs 删不掉）',
                    input: {
                        path: z.string().cliArg({
                            placeholder: '<path>',
                            desc: '要移除的挂载目录（配置里写的原样）',
                        }),
                    },
                    output: z.object({ removed: z.boolean(), mounts: z.array(DocMountInfo) }),
                }),
            },
        }),
    },
});

export interface DocsDeps {
    /** 项目目录（缺省 = 当前工作目录） */
    readonly projectDir?: string;
}

export function docsHandlers(deps?: DocsDeps): {
    docs: {
        list: () => { mounts: ReturnType<typeof docMountInfos> };
        add: (req: { input: { path: string } }) => { added: boolean; mounts: ReturnType<typeof docMountInfos> };
        remove: (req: { input: { path: string } }) => { removed: boolean; mounts: ReturnType<typeof docMountInfos> };
    };
} {
    const projectDir = deps?.projectDir ?? process.cwd();
    return {
        docs: {
            list: () => ({ mounts: docMountInfos(projectDir) }),
            add: ({ input }) => ({
                added: addDocMount(projectDir, input.path),
                mounts: docMountInfos(projectDir),
            }),
            remove: ({ input }) => ({
                removed: removeDocMount(projectDir, input.path),
                mounts: docMountInfos(projectDir),
            }),
        },
    };
}
