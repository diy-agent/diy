// demo 的 web 入口：只依赖 @diy-agent/agent-* 的 api 包（AgentProvider + AgentChatShadcn），
// 外加可选的渲染扩展 @diy-agent/a2ui（注册 a2ui / mermaid 围栏渲染器 —— 同一个围栏注册端口）。

import './styles.css';

import { useMemo } from 'react';
import { createRoot } from 'react-dom/client';

import { A2uiExpressFence, A2uiJsonFence, MermaidFence } from '@diy-agent/a2ui';
import { createHttpClient } from '@diy-agent/agent-client';
import { AgentProvider, registerFenceRenderer } from '@diy-agent/agent-ui';
import { AgentChatShadcn } from '@diy-agent/agent-ui-shadcn';

registerFenceRenderer(['a2ui', 'a2ui-json'], A2uiJsonFence);
registerFenceRenderer('a2ui-express', A2uiExpressFence);
registerFenceRenderer('mermaid', MermaidFence);

function Demo(): React.JSX.Element {
    const client = useMemo(() => createHttpClient({ baseUrl: '/api/agent' }), []);
    return (
        <div className="mx-auto flex min-h-screen max-w-2xl flex-col gap-3 p-6">
            <h1 className="text-lg font-medium">agent 轻量化组件 demo</h1>
            <p className="text-sm text-muted-foreground">
                只依赖 @diy-agent/agent-protocol / agent-runtime / agent-client / agent-ui / agent-ui-shadcn（a2ui 是可选渲染扩展）；
                安全模式：内存 store、没有任务域、没有 sqlite。
            </p>
            <AgentProvider client={client} threadId="demo">
                <AgentChatShadcn placeholder="问点什么…（试试「现在几点」/「画个卡片」）" />
            </AgentProvider>
        </div>
    );
}

createRoot(document.getElementById('root')!).render(<Demo />);
