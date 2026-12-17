// a2ui-extensions —— 组合根（apps/diy2）把 A2UI 包接到聊天宿主的通用扩展点上。
//
// 依赖倒置的接线处：
//   · 宿主（entity-chat）只提供**抽象端口**：围栏渲染器注册表（语言 → renderer）——
//     它完全不知道 A2UI / Mermaid / recharts 的存在；
//   · 实现包（@diy-agent/a2ui）只导出通用的 FenceProps 组件 —— 它也不 import entity-chat；
//   · 本文件（app 级装配）知道两边，负责把它们接上；main.tsx 进第一帧前 import 一次。
//
// 2026-12-17：富组件「表面变体」tab 已删（它不是另一套对话表面 —— 只是给 A2UI 块换渲染器风格的
// 对比实验开关；现在默认表面里含 Basic Catalog 之外组件/图表的消息会自动用富组件渲染器）。

import { registerFenceRenderer } from '@diy-agent/entity-chat';
import { A2uiExpressFence, A2uiJsonFence, MermaidFence } from '@diy-agent/a2ui';

registerFenceRenderer(['a2ui', 'a2ui-json'], A2uiJsonFence);
registerFenceRenderer('a2ui-express', A2uiExpressFence);
registerFenceRenderer('mermaid', MermaidFence);
