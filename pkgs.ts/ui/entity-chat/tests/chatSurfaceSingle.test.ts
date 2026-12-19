// chatSurfaceSingle.test.ts —— 「同一条提示别在两个地方各画一遍」。
//
// 2026-12-06 用户报的两条都是同一类问题：
//   · ask 提示在页面上下各出现一次（App.tsx 与 Surface.tsx 各挂了一份 `ChatStatusBar`）
//   · 「更早的内容已压缩」常驻横幅每进一次房间都占位置（`CompactCutBar`）
//
// 这类重复**渲染层测试抓不到**：两个组件都正常工作，只是同一件事被说了两遍。
// 而壳（`App.tsx`）与面（`surfaces/shadcn/Surface.tsx`）是两个文件，谁都不该替对方决定
// 「这块归谁画」。所以这里用源码级判据钉住**归属**：房间级状态条只在面里挂一次。
//
// 为什么读源码而不是渲染：`App.tsx` 要 client / store / surface 注册表齐了才能渲，
// 而为这件事搭一整套假宿主，测到的还是「渲染结果里有几个」—— 判据一样，代价大得多。
// 一旦将来有人把它移进面、或者再在壳里补一份，第一条断言就会红。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', 'src');

function source(relative: string): string {
    return readFileSync(join(SRC, relative), 'utf8');
}

/** 数「真正挂载」的次数（`<Name` 而不是注释或 import 里的名字） */
function mountsOf(text: string, name: string): number {
    return text.split(new RegExp(`<${name}[\\s/>]`, 'g')).length - 1;
}

describe('房间级提示只画一处', () => {
    it('ChatStatusBar（谁在等你 / 谁没动）只在面里挂一次，壳里不再挂', () => {
        // 批 19 / u64：渲染树提取后，diy2 面装配在 diy2-chat-view.tsx（legacy 与共享面共用）
        expect(mountsOf(source('diy2-chat-view.tsx'), 'ChatStatusBar')).toBe(1);
        expect(mountsOf(source('surfaces/shadcn/Surface.tsx'), 'ChatStatusBar')).toBe(0);
        expect(mountsOf(source('agent-surface.tsx'), 'ChatStatusBar')).toBe(0);
        expect(mountsOf(source('App.tsx'), 'ChatStatusBar')).toBe(0);
    });

    it('「更早的内容已压缩」常驻横幅不再挂载（组件文件已删）', () => {
        // 判据是「没挂 / 没导入」，不是「文中一次都不许提」—— 注释里留一句「为什么删掉」
        // 恰恰是接手的人最需要的东西，把它也算成违规只会逼人删掉解释。
        for (const file of ['surfaces/shadcn/Surface.tsx', 'diy2-chat-view.tsx', 'agent-surface.tsx', 'App.tsx']) {
            const text = source(file);
            expect(mountsOf(text, 'CompactCutBar')).toBe(0);
            expect(text).not.toMatch(/^import .*CompactCutBar/m);
        }
    });
});
