// nav/index.ts —— 侧栏的四个内建块（顺序 = 视觉从上到下：置顶 → 项目树 → 历史 → 未归属）。
//
// 2026-12-21：公开的 `registerNavSource` 插槽已删（零外部贡献者），这里是常量数组。

import type { NavSource } from '../nav';
import { historySource } from './history';
import { orphansSource } from './orphans';
import { pinnedSource } from './pinned';
import { projectsSource } from './projects';

export const NAV_SOURCES: readonly NavSource[] = [pinnedSource, projectsSource, historySource, orphansSource];
