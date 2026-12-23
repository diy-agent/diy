// main.tsx —— 主入口：工作台（固定骨架 + 区域内可配形态）取代原来的整页 `<EntityChatApp />`。
//
// 整页形态没有消失：它还在包里，`sidebar={false} taskPanel={false}` 就是工作台 center
// 里那块。导航 / 详情 / 资产各归自己的区域（见 src/workbench/pages.tsx）。
//
// CSS 顺序由 src/workbench/App.tsx 一处维护，这里不再引 —— 入口不该各排一份。

import './a2ui-extensions';

import { installStaleChunkGuard } from '@diy-agent/a2ui';

import { MockChatClient } from '@diy-agent/chat-core';
import { bootstrapStore, diy2, setDiy2Client } from '@diy-agent/entity-chat';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { RootErrorBoundary } from './root-error-boundary';
import { WorkbenchApp } from './workbench/App';
import { MigrationScreen } from './workbench/MigrationScreen';
import { DomInterferenceNotice } from './lib/DomInterferenceNotice';
import { installDomForensics } from './lib/dom-forensics';
import { configureDomIncidentTelemetry } from './lib/dom-incidents';
import { initMonitor, monitorConfigOf } from './lib/monitor';
import { installPinchPan } from './lib/pinch-pan';
import { GATE_POLL_MS, type GateMode, probeGateMode, watchGateMode } from './lib/migrate-gate';

// 地址同步**开着**（缺省值）：主入口是唯一的路由宿主，URL 就是「在看哪个房间」。
//   首屏 `/`               → replaceState 到 /chat/<第一个房间>
//   点侧栏 / 页内跳转       → pushState
//   刷新 / 贴链接 / 前进后退 → 落到地址里那个房间（store 的 pickAddress 负责）
bootstrapStore();
// DOM 干扰取证（第三方扩展 / 翻译改写 React 管的节点）：render 前开始盯原生的 childList 变更；
// 遥测走已有 /rpc（服务端落 OTel 日志 + /metrics counter，attribution 分开外部干扰 / app 错误）。
installDomForensics();
configureDomIncidentTelemetry((payload) => {
    void diy2.telemetry.domIncident(payload).catch(() => undefined);
});
// 触控板 pinch 放大后用滚轮/双指滑动平移放大画面（否则滚轮被内层滚动容器吃掉、卡在放大焦点）
installPinchPan();

// 发版 / 重建后旧页面的 lazy chunk 失效（如 mermaid 报 Failed to fetch dynamically
// imported module）：未被组件接住的那些也自动刷新一次恢复（见 @diy-agent/a2ui 的 staleChunk.ts）
installStaleChunkGuard();

/**
 * 前端监控（u58）：配置由服务端 `/api/info` 下发（`DIY_SENTRY_DSN` 配了才启用）。
 *
 * 为什么放在 render 之前、且**不 await**：崩溃与未捕获异常要在第一帧就可能发生，
 * 晚一步接入就会漏掉启动期的白屏；而网络慢也不能拖着首屏 —— 拿不到配置就当作没启用。
 */
void (async () => {
    try {
        const res = await fetch('/api/info', { headers: { accept: 'application/json' } });
        if (!res.ok) return;
        initMonitor(monitorConfigOf(await res.json()));
    } catch {
        // 拿不到配置 = 不启用监控，绝不影响界面
    }
})();

// dev 专用：`?mock=1` 时把传输换成内存实现 —— 无后端、无模型也能看见工具行 /
// 作业卡片 / 待答卡 / 错误条（它们不来自文本，真实模型不便宜也不可控）。
// 生产构建里 `import.meta.env.DEV` 为 false，整段被摇掉。
if (import.meta.env.DEV && new URLSearchParams(location.search).has('mock')) {
    void import('./dev-mock').then(({ MOCK_ASK, MOCK_SEED, MOCK_SCRIPT }) => {
        setDiy2Client(
            new MockChatClient({ seed: [...MOCK_SEED, { kind: 'ask', request: MOCK_ASK }], script: MOCK_SCRIPT }),
        );
    });
}

/**
 * 入口闸门：库还没迁完时，服务端装配的是「迁移态」app —— 这时候渲染迁移屏，不渲染工作台。
 *
 * 必须先问一次再渲染：工作台一挂载就会拉 chats/bots/models，库没迁完那些请求全是错的
 * （历史上就是「一开主界面就糊屏」）。
 */
function Root(): React.JSX.Element | null {
    const mock = import.meta.env.DEV && new URLSearchParams(location.search).has('mock');
    const [mode, setMode] = useState<GateMode>('loading');

    useEffect(() => {
        if (mock) {
            setMode('ready');
            return;
        }
        let stopped = false;
        void probeGateMode(fetch).then((next) => {
            if (!stopped) setMode(next ?? 'ready');
        });
        return () => {
            stopped = true;
        };
    }, [mock]);

    /*
     * 不手动刷新也要跟上服务端换态（2026-12-20）：diy2 重启后若有待跑迁移，服务端装配的是
     * 「迁移态」app——已经开着的页面（WorkbenchApp 已挂）不会自己变；靠定时探 `/api/migrate/state`
     * 自动切到迁移屏。反过来迁完换成真 app 也一样（不等用户刷）。
     */
    useEffect(() => {
        if (mock) return;
        return watchGateMode(
            (next) => {
                setMode((current) => (current === next ? current : next));
            },
            { pollMs: GATE_POLL_MS },
        );
    }, [mock]);

    if (mode === 'loading') return null;
    if (mode === 'migrate') return <MigrationScreen />;
    return <WorkbenchApp />;
}

createRoot(document.getElementById('root')!).render(
    <StrictMode>
        <RootErrorBoundary>
            {/* 归因提示（顶部障碍 banner / 左下角非障碍角标）；与 Root 平级，不被页面错误带走 */}
            <DomInterferenceNotice />
            <Root />
        </RootErrorBoundary>
    </StrictMode>,
);
