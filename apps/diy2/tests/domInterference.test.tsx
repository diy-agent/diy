// @vitest-environment happy-dom
// domInterference.test.tsx —— DOM 干扰取证 / 分级 / 聚合限频归因 / 混沌注入（2026-12-23 批 7）。
//
// 钉住用户口径：
//   · 确认是外部干扰（翻译 / 扩展痕迹）→ 显式归因给用户（障碍 banner / 非障碍角标）；
//   · 来源不明 → 不提示用户，只上报（遥测 attribution=unknown，归 app 问题排查）；
//   · 同类不刷屏：summary 聚合、同类 1 次 / TTL、全局同一时刻只 1 条 banner，其余排队；
//   · 混沌案例走真实链路（dom:translate / dom:translate-quiet / dom:extension / dom:unknown）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    classifyDomIncident,
    collectDomEvidence,
    domIncidentSignature,
    foreignMutationOf,
    isDomMismatchError,
    recordDomMutations,
    resetDomForensicsForTest,
    type DomEvidence,
} from '../src/lib/dom-forensics';
import {
    NOTICE_TTL_MS,
    configureDomIncidentTelemetry,
    dismissDomIncidentBanner,
    getDomIncidentView,
    reportDomIncident,
    resetDomIncidentsForTest,
    shouldAnnounceDomIncident,
    subscribeDomIncidents,
    type DomIncidentTelemetry,
} from '../src/lib/dom-incidents';
import { DomInterferenceNotice } from '../src/lib/DomInterferenceNotice';
import { DOM_CHAOS_PRESETS, domChaos, resetDomChaosForTest } from '../src/lib/dom-chaos';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function mismatchError(): Error {
    const error = new Error(
        "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
    );
    error.name = 'NotFoundError';
    return error;
}

function translateEvidence(): DomEvidence {
    return {
        translate: { detected: true, signals: ['html.translated-ltr/rtl'] },
        extension: { detected: false, signals: [] },
        mutations: [],
    };
}

function extensionEvidence(): DomEvidence {
    return {
        translate: { detected: false, signals: [] },
        extension: { detected: true, signals: ['DOM 标记 [data-gramm]'] },
        mutations: [],
    };
}

function cleanEvidence(): DomEvidence {
    return {
        translate: { detected: false, signals: [] },
        extension: { detected: false, signals: [] },
        mutations: [],
    };
}

let sent: DomIncidentTelemetry[] = [];

beforeEach(() => {
    resetDomForensicsForTest();
    resetDomIncidentsForTest();
    resetDomChaosForTest();
    sent = [];
    configureDomIncidentTelemetry((payload) => sent.push(payload));
    document.documentElement.className = '';
    document.body.innerHTML = '';
});

afterEach(() => {
    resetDomChaosForTest();
    resetDomIncidentsForTest();
    resetDomForensicsForTest();
    document.documentElement.className = '';
    document.body.innerHTML = '';
});

describe('DOM 不一致判据（React 18 + 19）', () => {
    it('React 18 DOMException / 原话与 React 19 TypeError 措辞都认，其它错误不认', () => {
        expect(isDomMismatchError(mismatchError())).toBe(true);
        expect(
            isDomMismatchError(
                new Error(
                    "Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.",
                ),
            ),
        ).toBe(true);
        expect(isDomMismatchError(new TypeError("Cannot read properties of null (reading 'removeChild')"))).toBe(true);
        expect(isDomMismatchError(new TypeError("Cannot read properties of null (reading 'insertBefore')"))).toBe(
            true,
        );
        expect(isDomMismatchError(new Error('boom-123'))).toBe(false);
    });

    it('签名归一同类：多余空白 / #id 不影响', () => {
        const a = domIncidentSignature(new Error('Failed  to execute #12 removeChild'));
        const b = domIncidentSignature(new Error('Failed to execute #99 removeChild'));
        expect(a).toBe(b);
    });
});

describe('取证：MutationObserver 痕迹与现状扫描', () => {
    it('外来节点归类：translate-font / extension-resource / extension-marker / custom-element / foreign-wrapper', () => {
        const now = 1000;
        const font = document.createElement('font');
        expect(foreignMutationOf(font, now)?.kind).toBe('translate-font');

        const img = document.createElement('img');
        img.setAttribute('src', 'chrome-extension://abcdef/icon.png');
        expect(foreignMutationOf(img, now)?.kind).toBe('extension-resource');

        const marker = document.createElement('div');
        marker.setAttribute('data-gramm', 'false');
        expect(foreignMutationOf(marker, now)?.kind).toBe('extension-marker');

        const custom = document.createElement('some-ext-host');
        expect(foreignMutationOf(custom, now)?.kind).toBe('custom-element');
        const grammarly = document.createElement('grammarly-desktop-integration');
        expect(foreignMutationOf(grammarly, now)?.kind).toBe('extension-marker');

        // React 管理的父节点里出现没有 React fiber 的 wrapper → 外来 wrapper
        const parent = document.createElement('div') as HTMLDivElement & { __reactFiber$test?: object };
        parent.__reactFiber$test = {};
        const span = document.createElement('span');
        parent.appendChild(span);
        expect(foreignMutationOf(span, now)?.kind).toBe('foreign-wrapper');
        // 带 fiber 的子节点（React 自己创建的）不算
        const own = document.createElement('span') as HTMLSpanElement & { __reactFiber$test?: object };
        own.__reactFiber$test = {};
        parent.appendChild(own);
        expect(foreignMutationOf(own, now)).toBeUndefined();
    });

    it('recordDomMutations 累积痕迹，collectDomEvidence 能读出翻译 / 扩展痕迹', () => {
        const font = document.createElement('font');
        recordDomMutations([
            { type: 'childList', addedNodes: [font] } as unknown as MutationRecord,
        ]);
        let evidence = collectDomEvidence();
        expect(evidence.translate.detected).toBe(true);
        expect(evidence.mutations.some((hit) => hit.kind === 'translate-font')).toBe(true);

        // 换扩展标记
        resetDomForensicsForTest();
        const marker = document.createElement('div');
        marker.setAttribute('data-gramm', 'false');
        document.body.appendChild(marker);
        evidence = collectDomEvidence();
        expect(evidence.extension.detected).toBe(true);
        expect(evidence.extension.signals.some((line) => line.includes('data-gramm'))).toBe(true);
    });

    it('翻译痕迹：html.translated-ltr 与 <font> 都算', () => {
        document.documentElement.classList.add('translated-ltr');
        expect(collectDomEvidence().translate.detected).toBe(true);
        document.documentElement.classList.remove('translated-ltr');
        document.body.appendChild(document.createElement('font'));
        expect(collectDomEvidence().translate.detected).toBe(true);
    });
});

describe('分级：确认外部干扰 vs 非障碍 vs 未知', () => {
    it('翻译痕迹 → external_interference；1 次非障碍、窗口内 2 次障碍', () => {
        const once = classifyDomIncident({ error: mismatchError(), evidence: translateEvidence(), occurrencesInWindow: 1 });
        expect(once).toMatchObject({
            kind: 'dom-mismatch',
            source: 'translate',
            attribution: 'external_interference',
            severity: 'non-blocking',
        });
        const twice = classifyDomIncident({ error: mismatchError(), evidence: translateEvidence(), occurrencesInWindow: 2 });
        expect(twice.severity).toBe('blocking');
    });

    it('扩展痕迹（无翻译）→ source=extension', () => {
        const result = classifyDomIncident({ error: mismatchError(), evidence: extensionEvidence(), occurrencesInWindow: 2 });
        expect(result).toMatchObject({ source: 'extension', attribution: 'external_interference', severity: 'blocking' });
    });

    it('无任何痕迹 → unknown（不归外部干扰，重复也不升障碍）', () => {
        const result = classifyDomIncident({ error: mismatchError(), evidence: cleanEvidence(), occurrencesInWindow: 3 });
        expect(result).toMatchObject({
            kind: 'dom-mismatch',
            source: 'unknown',
            attribution: 'unknown',
            severity: 'non-blocking',
        });
    });

    it('非 DOM mismatch 错误 → app-error（不进干扰提示）', () => {
        const result = classifyDomIncident({ error: new Error('boom'), evidence: cleanEvidence() });
        expect(result).toMatchObject({ kind: 'app-error', attribution: 'app_error' });
    });
});

describe('聚合限频与归因提示', () => {
    it('确认外部干扰：单次非障碍不弹 banner（has lastExternal）；窗口内重复 → 障碍 banner + 遥测标签', () => {
        const first = reportDomIncident({
            error: mismatchError(),
            evidence: translateEvidence(),
            now: 10_000,
        });
        expect(first.severity).toBe('non-blocking');
        expect(getDomIncidentView().banner).toBeNull();
        expect(getDomIncidentView().lastExternal).not.toBeNull();
        expect(getDomIncidentView().externalCount).toBe(1);

        const second = reportDomIncident({
            error: mismatchError(),
            evidence: translateEvidence(),
            now: 10_500,
        });
        expect(second.severity).toBe('blocking');
        expect(getDomIncidentView().banner?.signature).toBe(second.signature);
        expect(getDomIncidentView().externalCount).toBe(2);

        expect(sent.length).toBe(2);
        expect(sent[1]).toMatchObject({
            attribution: 'external_interference',
            source: 'translate',
            severity: 'blocking',
            occurrences: 2,
        });
        expect(sent[1]?.evidence).toMatchObject({ translate: { detected: true } });
    });

    it('来源不明：不提示用户（无 banner / 计数 0），只发遥测且 attribution=unknown', () => {
        reportDomIncident({ error: mismatchError(), evidence: cleanEvidence(), now: 20_000 });
        reportDomIncident({ error: mismatchError(), evidence: cleanEvidence(), now: 20_400 });
        expect(getDomIncidentView()).toMatchObject({ banner: null, externalCount: 0, lastExternal: null });
        expect(sent.length).toBe(2);
        expect(sent[1]).toMatchObject({ attribution: 'unknown', source: 'unknown', occurrences: 2 });
    });

    it('同类只提示一次（TTL）：关掉后同一窗口内不再弹；过 TTL 才可再提示', () => {
        const t0 = 30_000;
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: t0 });
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: t0 + 100 });
        expect(getDomIncidentView().banner).not.toBeNull();
        dismissDomIncidentBanner();
        expect(getDomIncidentView().banner).toBeNull();

        // 冷却期内再炸（仍算障碍）也不重弹
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: t0 + 500 });
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: t0 + 600 });
        expect(getDomIncidentView().banner).toBeNull();

        // 过 TTL 后可以再提示
        const later = t0 + NOTICE_TTL_MS + 1_000;
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: later });
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: later + 100 });
        expect(getDomIncidentView().banner).not.toBeNull();

        const history = new Map([['sig', t0]]);
        expect(shouldAnnounceDomIncident('sig', history, t0 + 10)).toBe(false);
        expect(shouldAnnounceDomIncident('sig', history, t0 + NOTICE_TTL_MS)).toBe(true);
    });

    it('全局同一时刻只 1 条 banner：另一类签名排队，关掉后补位', () => {
        const t = 50_000;
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: t });
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: t + 100 });
        const extErr = new TypeError("Cannot read properties of null (reading 'removeChild')");
        reportDomIncident({ error: extErr, evidence: extensionEvidence(), now: t + 200 });
        reportDomIncident({ error: extErr, evidence: extensionEvidence(), now: t + 300 });
        expect(getDomIncidentView().banner?.source).toBe('translate');
        expect(getDomIncidentView().queued).toBe(1);

        dismissDomIncidentBanner();
        expect(getDomIncidentView().banner?.source).toBe('extension');
        expect(getDomIncidentView().queued).toBe(0);
    });
});

describe('UI：归因 banner / 低打扰角标', () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it('障碍 banner：「不是 diy2 的问题」+ 证据 / 知道了；关掉后剩角标', async () => {
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: 60_000 });
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: 60_100 });
        await act(async () => {
            root.render(<DomInterferenceNotice />);
        });
        const banner = container.querySelector('[data-dom-interference-banner]');
        expect(banner?.textContent).toContain('不是 diy2 的问题');
        expect(banner?.textContent).toContain('网页翻译');

        const ack = Array.from(banner?.querySelectorAll('button') ?? []).find((button) =>
            button.textContent?.includes('知道了'),
        );
        await act(async () => {
            ack?.click();
        });
        expect(container.querySelector('[data-dom-interference-banner]')).toBeNull();
        expect(container.querySelector('[data-dom-interference-badge]')?.textContent).toContain('检测到外部干扰 ×2');
    });

    it('来源不明不渲染任何提示', async () => {
        reportDomIncident({ error: mismatchError(), evidence: cleanEvidence(), now: 70_000 });
        await act(async () => {
            root.render(<DomInterferenceNotice />);
        });
        expect(container.querySelector('[data-dom-interference-banner]')).toBeNull();
        expect(container.querySelector('[data-dom-interference-badge]')).toBeNull();
    });

    it('非障碍确认外部干扰：不弹 banner，只出现低打扰角标', async () => {
        reportDomIncident({ error: mismatchError(), evidence: translateEvidence(), now: 80_000 });
        await act(async () => {
            root.render(<DomInterferenceNotice />);
        });
        expect(container.querySelector('[data-dom-interference-banner]')).toBeNull();
        expect(container.querySelector('[data-dom-interference-badge]')?.textContent).toContain('检测到外部干扰 ×1');
    });

    it('订阅回调：状态变化会通知 UI 重渲', async () => {
        let calls = 0;
        const unsubscribe = subscribeDomIncidents(() => {
            calls += 1;
        });
        reportDomIncident({ error: mismatchError(), evidence: cleanEvidence(), now: 90_000 });
        expect(calls).toBeGreaterThan(0);
        unsubscribe();
    });
});

describe('混沌注入（dom: 分类）', () => {
    it('四类预设 + 面板同分类；translate → 障碍 banner；extension → 扩展 banner', async () => {
        expect(DOM_CHAOS_PRESETS.map((preset) => preset.category)).toEqual(['dom', 'dom', 'dom', 'dom']);
        document.body.innerHTML = '<div id="root"><div>hello world text</div></div>';

        await domChaos.apply(['dom:translate']);
        expect(document.documentElement.classList.contains('translated-ltr')).toBe(true);
        expect(getDomIncidentView().banner?.source).toBe('translate');
        expect((await domChaos.state()).hits).toBe(1);

        await domChaos.off();
        expect(document.documentElement.classList.contains('translated-ltr')).toBe(false);
        dismissDomIncidentBanner();
        // 同类签名（错误原文相同）在 TTL 内不重弹；换一个干净会话验扩展路径
        resetDomIncidentsForTest();
        configureDomIncidentTelemetry((payload) => sent.push(payload));

        await domChaos.apply(['dom:extension']);
        expect(document.querySelector('[data-gramm]')).not.toBeNull();
        expect(getDomIncidentView().banner?.source).toBe('extension');
        await domChaos.off();
        expect(document.querySelector('[data-gramm]')).toBeNull();
    });

    it('dom:unknown → 不提示用户，只走遥测（unknown）；不接受非 dom 行；关掉清状态', async () => {
        const before = sent.length;
        const result = await domChaos.apply(['dom:unknown', 'status=500']);
        expect(result.rejected).toEqual(['status=500']);
        expect(getDomIncidentView().banner).toBeNull();
        expect(getDomIncidentView().externalCount).toBe(0);
        expect(sent.slice(before).every((payload) => payload.attribution === 'unknown')).toBe(true);

        const off = await domChaos.off();
        expect(off.enabled).toBe(false);
        expect(off.hits).toBe(0);
    });

    it('dom:translate-quiet → 非障碍（只角标）', async () => {
        document.body.innerHTML = '<div id="root"><div>hello world text</div></div>';
        await domChaos.apply(['dom:translate-quiet']);
        expect(getDomIncidentView().banner).toBeNull();
        expect(getDomIncidentView().lastExternal?.severity).toBe('non-blocking');
        await domChaos.off();
    });
});

describe('入口 HTML 源头 opt-out 翻译', () => {
    it('index.html 带 translate="no" 与 google notranslate', async () => {
        const { readFileSync } = await import('node:fs');
        const { join } = await import('node:path');
        const html = readFileSync(join(import.meta.dirname, '..', 'index.html'), 'utf8');
        expect(html).toContain('translate="no"');
        expect(html).toContain('name="google" content="notranslate"');
        expect(html).toContain('notranslate');
    });
});

