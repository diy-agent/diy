// composer.tsx —— shadcn 皮肤的输入区：复用 agent-ui 的 `useComposer` 行为（回车 / IME /
// 多行 / 发送停止 / 禁用 / extras），只换外观（ui-shadcn 的 Textarea + Button）。
//
// 迁移页与 demo 的 AgentChatShadcn 都用这一份（不再各写一个 Composer）。

import type { ReactNode } from 'react';

import { useComposer } from '@diy-agent/agent-ui';
import { Button, Textarea, cn } from '@diy-agent/ui-shadcn';

export interface AgentComposerShadcnProps {
    onSend(text: string): unknown;
    onStop?(): unknown;
    running?: boolean;
    disabled?: boolean;
    placeholder?: string;
    /** 输入框下方的额外内容：模型 chip、上下文信息… */
    extras?: ReactNode;
    className?: string;
}

/** shadcn 皮肤版输入区：多行 Textarea + 发送/停止 Button + extras 插槽 */
export function AgentComposerShadcn(props: AgentComposerShadcnProps): ReactNode {
    const composer = useComposer({ onSend: props.onSend, running: props.running, disabled: props.disabled });
    return (
        <form
            className={cn('flex flex-col gap-2', props.className)}
            onSubmit={(event) => {
                event.preventDefault();
                composer.submit();
            }}
        >
            <div className="flex items-end gap-2">
                <Textarea
                    value={composer.draft}
                    rows={2}
                    onChange={(event) => composer.setDraft(event.target.value)}
                    onKeyDown={composer.onKeyDown}
                    onCompositionStart={composer.onCompositionStart}
                    onCompositionEnd={composer.onCompositionEnd}
                    placeholder={props.placeholder ?? '说点什么…'}
                    aria-label="消息"
                    disabled={props.disabled}
                    className="min-h-16 flex-1"
                />
                <div className="flex shrink-0 items-center gap-1">
                    <Button
                        type="submit"
                        disabled={props.disabled === true || props.running === true || composer.draft.trim() === ''}
                    >
                        发送
                    </Button>
                    {props.running === true && props.onStop !== undefined ? (
                        <Button type="button" variant="outline" onClick={() => void props.onStop?.()}>
                            停止
                        </Button>
                    ) : null}
                </div>
            </div>
            {props.extras !== undefined ? (
                <div className="agent-composer-extras flex items-center gap-2">{props.extras}</div>
            ) : null}
        </form>
    );
}
