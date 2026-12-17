// demo 的 web 入口：只依赖 @diy-agent/agent-* 的 UI api 包（AgentProvider + AgentChatShadcn）。
// 没有 diy2 的 task / unit / 账本 / sqlite —— 一个最小 app 就是这样把它装起来的。

import './styles.css';

import { useMemo } from 'react';
import { createRoot } from 'react-dom/client';

import { createHttpClient } from '@diy-agent/agent-client';
import { AgentProvider } from '@diy-agent/agent-ui';
import { AgentChatShadcn } from '@diy-agent/agent-ui-shadcn';

function Demo(): React.JSX.Element {
    const client = useMemo(() => createHttpClient({ baseUrl: '/api/agent' }), []);
    return (
        <div className="mx-auto flex min-h-screen max-w-2xl flex-col gap-3 p-6">
            <h1 className="text-lg font-medium">agent 轻量化组件 demo</h1>
            <p className="text-sm text-muted-foreground">
                只依赖 @diy-agent/agent-protocol / agent-runtime / agent-client / agent-ui / agent-ui-shadcn；
                安全模式：内存 store、没有任务域、没有 sqlite。
            </p>
            <AgentProvider client={client} threadId="demo">
                <AgentChatShadcn placeholder="问点什么…（试试「现在几点」）" />
            </AgentProvider>
        </div>
    );
}

createRoot(document.getElementById('root')!).render(<Demo />);
