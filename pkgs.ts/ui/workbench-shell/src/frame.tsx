// frame.tsx —— 壳的根容器：整屏 column（标题栏横跨整宽，下面是「导航 + 骨架」）。
//
// 为什么单独导出：高度 / 背景 / 列方向本来就是**布局规范**的一部分，但它们原先写在各 app
// 自己的 `<div className="wb-shell">` 里（diy2 的 App.tsx 有 5 处）—— 新 app 忘了套这一层，
// 拿到的就是透明背景 + 塌陷高度，看起来像「壳坏了」。
//
// 它只摆 children：业务内容（横幅、页面、弹窗）由调用方决定。

import type { ReactNode } from 'react';

export function ShellFrame({ children }: { children: ReactNode }): React.JSX.Element {
    return <div className="wb-shell">{children}</div>;
}
