// errorCard.test.tsx —— 错误卡的「三层信息」在不在（机器码 / 归因 / 原始开关）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ErrorCard } from '../src/components/ErrorCard';

const FACTS = {
    code: 'gateway/429',
    origin: 'gateway' as const,
    retryable: true,
    httpStatus: 429,
    raw: { type: 'AI_APICallError', message: 'The inference service is overloaded.' },
};

describe('ErrorCard', () => {
    it('给了动作就画出来（可重试的失败：卡上有「重试」）', () => {
        const html = renderToStaticMarkup(
            <ErrorCard message="连不上网关，稍后重试。" facts={FACTS} action={<button>重试</button>} />,
        );
        expect(html).toContain('data-slot="alert-action"');
        expect(html).toContain('重试');
    });

    it('有人话 + 机器码 + 归因 + 可重试（默认不展开原始）', () => {
        const html = renderToStaticMarkup(<ErrorCard message="模型网关过载（429），稍后重试。" facts={FACTS} />);
        expect(html).toContain('模型网关过载（429）');
        expect(html).toContain('gateway/429');
        expect(html).toContain('网关');
        expect(html).toContain('可重试');
        expect(html).toContain('HTTP 429');
        expect(html).toContain('原始');
        // 原始内容默认不渲染（只在点了「原始」之后出现）
        expect(html).not.toContain('AI_APICallError');
    });

    it('没有 facts 的老数据：退回一句话，不硬凑徽章', () => {
        const html = renderToStaticMarkup(<ErrorCard message="上游停摆：本轮已中止。" />);
        expect(html).toContain('上游停摆');
        expect(html).not.toContain('可重试');
        expect(html).not.toContain('原始');
    });

    it('inline 密度：一行 + 右侧动作，不摆机器码/原始（那是 card 的事）', () => {
        const html = renderToStaticMarkup(
            <ErrorCard density="inline" message="会话历史加载失败：连不上实例（ECONNREFUSED）。" action={<button>重试</button>} />,
        );
        expect(html).toContain('会话历史加载失败');
        expect(html).toContain('重试');
        // inline 只讲「这块没取到」，不铺开归因信息
        expect(html).not.toContain('原始');
    });

    it('模型未启用：错卡上有「启用」按钮 + 「模型设置」链接（facts.model）', () => {
        const html = renderToStaticMarkup(
            <ErrorCard
                message="模型 opencode/deepseek-v4-flash 未启用，禁止使用（model.yaml 的 filter.exclude 把它关了）。"
                facts={{
                    code: 'model/disabled',
                    origin: 'app',
                    retryable: false,
                    model: { providerId: 'opencode', modelId: 'deepseek-v4-flash', reason: 'disabled' },
                }}
            />,
        );
        expect(html).toContain('未启用，禁止使用');
        expect(html).toContain('启用');
        expect(html).toContain('模型设置');
        expect(html).toContain('href="/settings/model"');
    });

    it('模型目录里没有（missing）：只给配置链接，不给「启用」按钮', () => {
        const html = renderToStaticMarkup(
            <ErrorCard
                message="模型目录里没有 acme/nope"
                facts={{
                    code: 'model/not-found',
                    origin: 'app',
                    retryable: false,
                    model: { providerId: 'acme', modelId: 'nope', reason: 'missing' },
                }}
            />,
        );
        expect(html).toContain('模型设置');
        expect(html).not.toMatch(/>\s*启用\s*</);
    });

    it('不值得重试的错误要明说（401 那种）', () => {
        const html = renderToStaticMarkup(
            <ErrorCard message="模型网关拒绝了请求：API key 无效或过期。" facts={{ ...FACTS, code: 'provider/401', origin: 'provider', retryable: false, httpStatus: 401 }} />,
        );
        expect(html).toContain('不值得重试');
    });
});
