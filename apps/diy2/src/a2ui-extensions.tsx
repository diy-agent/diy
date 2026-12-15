// a2ui-extensions —— 组合根（apps/diy2）把 A2UI 包接到聊天宿主的通用扩展点上。
//
// 依赖倒置的接线处：
//   · 宿主（entity-chat）只提供两个**抽象端口**：围栏渲染器注册表（语言 → renderer）、
//     表面变体注册（wrap 默认表面）—— 它完全不知道 A2UI / Mermaid / recharts 的存在；
//   · 实现包（@diy-agent/a2ui）只导出通用的 FenceProps 组件与 A2uiStyleProvider ——
//     它也不 import entity-chat；
//   · 本文件（app 级装配）知道两边，负责把它们接上；main.tsx 进第一帧前 import 一次。

import { registerFenceRenderer, registerSurfaceVariant } from '@diy-agent/entity-chat';
import { A2uiExpressFence, A2uiJsonFence, A2uiStyleProvider, MermaidFence } from '@diy-agent/a2ui';

registerFenceRenderer(['a2ui', 'a2ui-json'], A2uiJsonFence);
registerFenceRenderer('a2ui-express', A2uiExpressFence);
registerFenceRenderer('mermaid', MermaidFence);

registerSurfaceVariant({
    id: 'rich',
    name: '富组件',
    hint: '同会话，A2UI 块改用 CopilotKit playground 风格富组件渲染（对比实验）',
    wrap: (Base, props) => (
        <A2uiStyleProvider value="rich">
            <Base {...props} />
        </A2uiStyleProvider>
    ),
});
