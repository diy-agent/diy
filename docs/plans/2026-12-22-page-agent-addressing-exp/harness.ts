// harness.ts —— 页面寻址对比实验（在浏览器里跑）：PageController 编号 vs Sightline ref vs 自研语义 Locator
// 由 esbuild 打成 IIFE 后注入 fixture 页。
import { PageController } from '@page-agent/page-controller';
import { createSightline } from '@smidge/sightline';

type Outcome = 'success' | 'mis-target' | 'not-found' | 'ambiguous' | 'stale' | 'other';

interface TrialResult {
    strategy: string;
    outcome: Outcome;
    detail?: string;
    ms?: number;
    chars?: number;
}

interface ScenarioResult {
    scenario: string;
    results: TrialResult[];
}

const clickLog: string[] = [];
document.addEventListener(
    'click',
    (e) => {
        const t = e.target as Element | null;
        const holder = t?.closest?.('[data-id]');
        clickLog.push(holder?.getAttribute('data-id') ?? 'none');
    },
    true,
);

function root(): HTMLElement {
    let r = document.getElementById('exp-root');
    if (!r) {
        r = document.createElement('div');
        r.id = 'exp-root';
        document.body.appendChild(r);
    }
    return r;
}

function reset(html: string): void {
    const r = root();
    r.innerHTML = html;
    clickLog.length = 0;
}

interface Scenario {
    name: string;
    html: string;
    expected: string; // data-id of the intended element
    /** 页面变化的模拟（快照之后触发） */
    mutate: () => Promise<void>;
    /** 从 PageController 的 snapshot content 里找目标的编号 */
    pcIndex: (content: string) => number | null;
    /** Sightline 快照里目标的可见名（find 用） */
    slName: string;
    slRole?: string;
    /** 自研语义 Locator（可能是数组：测不同形态） */
    locators: Array<{ tag: string; loc: Loc }>;
}

interface Loc {
    agentId?: string;
    role?: string;
    name?: string;
    text?: string;
    within?: Loc;
}

// ---------- 自研语义 Locator（实验用的最小实现） ----------

function normWords(s: string): string[] {
    return s
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .split(' ')
        .filter((w) => w !== '');
}
function sameWords(a: string, b: string): boolean {
    const wa = normWords(a);
    const wb = normWords(b);
    return wa.length === wb.length && wa.every((w, i) => w === wb[i]);
}

function implicitRole(el: Element): string | null {
    const tag = el.tagName.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'input') {
        const t = (el.getAttribute('type') ?? 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'submit' || t === 'button') return 'button';
        return 'textbox';
    }
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'li') return 'listitem';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'h1' || tag === 'h2' || tag === 'h3') return 'heading';
    if (tag === 'section' || tag === 'main') return 'region';
    return null;
}
function roleOf(el: Element): string | null {
    return el.getAttribute('role') ?? implicitRole(el);
}
function ownTextOf(el: Element): string {
    const clone = el.cloneNode(true) as Element;
    clone.querySelectorAll('button, a, [role="button"], [role="link"], input, select, textarea').forEach((n) => n.remove());
    return (clone.textContent ?? '').trim();
}
function accessibleName(el: Element): string {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim() !== '') return aria.trim();
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
        const t = lb
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent ?? '')
            .join(' ')
            .trim();
        if (t) return t;
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
        const id = el.id;
        if (id) {
            const l = document.querySelector(`label[for="${id}"]`);
            if (l?.textContent) return l.textContent.trim();
        }
        const wrap = el.closest('label');
        if (wrap?.textContent) return wrap.textContent.trim();
        const ph = el.getAttribute('placeholder');
        if (ph) return ph.trim();
        return '';
    }
    const r = roleOf(el);
    if (r === 'listitem' || r === 'region' || r === 'heading' || r === 'list') return ownTextOf(el);
    return (el.textContent ?? '').trim();
}
function isShown(el: Element): boolean {
    if (el.closest('[aria-hidden="true"], [inert], [hidden]')) return false;
    const he = el as HTMLElement;
    if (he.getClientRects().length === 0) return false;
    const st = getComputedStyle(he);
    return st.visibility !== 'hidden' && st.display !== 'none';
}

function resolveLoc(loc: Loc, scope: Element | Document = document): { status: string; el?: Element; count?: number } {
    if (loc.agentId) {
        const found = scope.querySelector(`[data-agent-id="${loc.agentId}"]`);
        if (!found) return { status: 'not-found' };
        return isShown(found) ? { status: 'found', el: found } : { status: 'stale' };
    }
    let searchRoot: Element | Document = scope;
    if (loc.within) {
        const w = resolveLoc(loc.within, scope);
        if (w.status !== 'found' || !w.el) return { status: w.status === 'found' ? 'not-found' : w.status };
        searchRoot = w.el;
    }
    const all = Array.from(searchRoot.querySelectorAll('*'));
    const cands = all.filter((el) => {
        if (loc.role !== undefined && roleOf(el) !== loc.role) return false;
        if (loc.name !== undefined) {
            if (!sameWords(accessibleName(el), loc.name)) return false;
        }
        if (loc.text !== undefined) {
            if (!sameWords(ownTextOf(el), loc.text)) return false;
            // 只留最深的命中元素（祖先也含同样文字，不算候选）
            const deeper = Array.from(el.querySelectorAll('*')).some((d) => sameWords(ownTextOf(d), loc.text!));
            if (deeper) return false;
        }
        return isShown(el);
    });
    if (cands.length === 0) return { status: 'not-found' };
    if (cands.length > 1) return { status: 'ambiguous', count: cands.length };
    return { status: 'found', el: cands[0] };
}

// ---------- 场景 ----------

const scenarios: Scenario[] = [
    {
        name: 'S1 重挂载（同结构重建）',
        html: '<div id="host"><button data-id="save" data-agent-id="form.save" aria-label="保存">保存</button></div>',
        expected: 'save',
        mutate: async () => {
            const host = document.getElementById('host')!;
            host.innerHTML = '<button data-id="save" data-agent-id="form.save" aria-label="保存">保存</button>';
        },
        pcIndex: (c) => {
            const line = c.split('\n').find((l) => l.includes('保存') && /\[\d+\]/.test(l));
            return line ? Number(line.match(/\[(\d+)\]/)![1]) : null;
        },
        slName: '保存',
        slRole: 'button',
        locators: [
            { tag: 'agentId', loc: { agentId: 'form.save' } },
            { tag: 'role+name', loc: { role: 'button', name: '保存' } },
        ],
    },
    {
        name: 'S2 列表重排 + 插入新行',
        html:
            '<ul id="list">' +
            '<li data-id="row-A"><span>项目 A</span><button data-id="edit-A" data-agent-id="item:A:edit">编辑</button></li>' +
            '<li data-id="row-B"><span>项目 B</span><button data-id="edit-B" data-agent-id="item:B:edit">编辑</button></li>' +
            '<li data-id="row-C"><span>项目 C</span><button data-id="edit-C" data-agent-id="item:C:edit">编辑</button></li>' +
            '</ul>',
        expected: 'edit-B',
        mutate: async () => {
            const list = document.getElementById('list')!;
            const A = document.querySelector('[data-id="row-A"]')!;
            const B = document.querySelector('[data-id="row-B"]')!;
            const C = document.querySelector('[data-id="row-C"]')!;
            const D = document.createElement('li');
            D.dataset.id = 'row-D';
            D.innerHTML = '<span>项目 D</span><button data-id="edit-D" data-agent-id="item:D:edit">编辑</button>';
            // 新顺序：D, C, A, B
            list.replaceChildren(D, C, A, B);
        },
        // 原快照里第 2 个「编辑」= B 的
        pcIndex: (c) => {
            const lines = c.split('\n').filter((l) => l.includes('编辑') && /\[\d+\]/.test(l));
            return lines.length >= 2 ? Number(lines[1].match(/\[(\d+)\]/)![1]) : null;
        },
        slName: '编辑',
        slRole: 'button',
        locators: [
            { tag: 'agentId', loc: { agentId: 'item:B:edit' } },
            { tag: 'role+name', loc: { role: 'button', name: '编辑' } },
            { tag: 'role+name+within', loc: { role: 'button', name: '编辑', within: { role: 'listitem', name: '项目 B' } } },
        ],
    },
    {
        name: 'S3 重名按钮（两张卡片各一个「删除」）',
        html:
            '<section data-id="card-1"><h2>订单 1</h2><button data-id="del-1">删除</button></section>' +
            '<section data-id="card-2"><h2>订单 2</h2><button data-id="del-2">删除</button></section>',
        expected: 'del-2',
        mutate: async () => {},
        pcIndex: (c) => {
            const lines = c.split('\n').filter((l) => l.includes('删除') && /\[\d+\]/.test(l));
            return lines.length >= 2 ? Number(lines[1].match(/\[(\d+)\]/)![1]) : null;
        },
        slName: '删除',
        slRole: 'button',
        locators: [
            { tag: 'role+name', loc: { role: 'button', name: '删除' } },
            { tag: 'role+name+within', loc: { role: 'button', name: '删除', within: { role: 'region', name: '订单 2' } } },
        ],
    },
    {
        name: 'S4 弹窗打开（背景被 aria-hidden）',
        html: '<main id="main"><button data-id="save" data-agent-id="form.save">保存</button></main><div id="dlg-root"></div>',
        expected: 'save',
        mutate: async () => {
            document.getElementById('main')!.setAttribute('aria-hidden', 'true');
            document.getElementById('dlg-root')!.innerHTML =
                '<div role="dialog" aria-modal="true"><h2>设置</h2><button data-id="close">关闭</button></div>';
        },
        pcIndex: (c) => {
            const line = c.split('\n').find((l) => l.includes('保存') && /\[\d+\]/.test(l));
            return line ? Number(line.match(/\[(\d+)\]/)![1]) : null;
        },
        slName: '保存',
        slRole: 'button',
        locators: [
            { tag: 'agentId', loc: { agentId: 'form.save' } },
            { tag: 'role+name', loc: { role: 'button', name: '保存' } },
        ],
    },
    {
        name: 'S5 异步插入新按钮（150ms）',
        html: '<div><button data-id="submit" data-agent-id="form.submit">提交</button></div>',
        expected: 'submit',
        mutate: async () => {
            await new Promise((r) => setTimeout(r, 150));
            const submit = document.querySelector('[data-id="submit"]')!;
            const nb = document.createElement('button');
            nb.dataset.id = 'new';
            nb.textContent = '新功能';
            submit.parentElement!.insertBefore(nb, submit);
        },
        pcIndex: (c) => {
            const line = c.split('\n').find((l) => l.includes('提交') && /\[\d+\]/.test(l));
            return line ? Number(line.match(/\[(\d+)\]/)![1]) : null;
        },
        slName: '提交',
        slRole: 'button',
        locators: [
            { tag: 'agentId', loc: { agentId: 'form.submit' } },
            { tag: 'role+name', loc: { role: 'button', name: '提交' } },
        ],
    },
    {
        name: 'S6 ARIA 不全（无 role 的 div，onclick，文字「生成」）',
        html: '<div class="toolbar"><div data-id="gen" data-agent-id="gen.action" onclick="void 0">生成</div></div>',
        expected: 'gen',
        mutate: async () => {},
        pcIndex: (c) => {
            const line = c.split('\n').find((l) => l.includes('生成') && /\[\d+\]/.test(l));
            return line ? Number(line.match(/\[(\d+)\]/)![1]) : null;
        },
        slName: '生成',
        slRole: undefined,
        locators: [
            { tag: 'agentId', loc: { agentId: 'gen.action' } },
            { tag: 'role+name', loc: { role: 'button', name: '生成' } },
            { tag: 'text', loc: { text: '生成' } },
        ],
    },
];

// ---------- 跑单个策略 ----------

async function runPc(sc: Scenario): Promise<TrialResult> {
    reset(sc.html);
    const pc = new PageController({});
    try {
        const t0 = performance.now();
        const st = await pc.getBrowserState();
        const ms = performance.now() - t0;
        const chars = st.content.length;
        const idx = sc.pcIndex(st.content);
        if (idx === null) return { strategy: 'PageController-index', outcome: 'not-found', detail: '快照里没有该元素', ms, chars };
        await sc.mutate();
        // 与我们 page-bridge 的 actOn 一致：act 前 updateTree()，然后用旧 index
        await pc.updateTree();
        clickLog.length = 0;
        const r = await pc.clickElement(idx);
        if (clickLog.length === 0) {
            return {
                strategy: 'PageController-index',
                outcome: 'not-found',
                detail: `clickElement(${idx}) 没触发点击: ${r.message}`,
                ms,
                chars,
            };
        }
        const got = clickLog[clickLog.length - 1];
        return {
            strategy: 'PageController-index',
            outcome: got === sc.expected ? 'success' : 'mis-target',
            detail: `点到了 ${got}`,
            ms,
            chars,
        };
    } catch (e) {
        return { strategy: 'PageController-index', outcome: 'other', detail: String(e) };
    } finally {
        pc.dispose();
    }
}

async function runSightline(sc: Scenario): Promise<TrialResult[]> {
    reset(sc.html);
    const s = createSightline({ refs: true, infer: false, skip: '[data-page-assistant-root]' });
    const t0 = performance.now();
    const cap = s.capture();
    const ms = performance.now() - t0;
    const chars = cap?.text.length ?? 0;
    if (!cap) {
        const out: TrialResult[] = [{ strategy: 'Sightline', outcome: 'not-found', detail: 'capture 返回 null' }];
        if (sc.name.startsWith('S6')) {
            const si = createSightline({ refs: true, infer: true });
            const ci = si.capture();
            const txt = ci?.text ?? '';
            out.push({
                strategy: 'Sightline(infer:true)',
                outcome: txt.includes(sc.slName) ? 'success' : 'not-found',
                detail: txt.includes(sc.slName) ? `列了「${sc.slName}」` : '也没列',
                ms: ci?.stats.ms,
                chars: txt.length,
            });
        }
        return out;
    }
    // 目标元素 → 它在快照里的 ref
    const targetEl = document.querySelector(`[data-id="${sc.expected}"]`);
    let ref: string | null = null;
    for (const [r, el] of cap.refs) {
        if (el === targetEl) {
            ref = r;
            break;
        }
    }
    if (ref === null) {
        return [{ strategy: 'Sightline(ref)', outcome: 'not-found', detail: 'cap.refs 里没有目标（快照未收录）', ms, chars }];
    }
    await sc.mutate();
    // ① 直接用快照里的 ref resolve
    const el = s.resolve(ref);
    let outcomeRaw: Outcome;
    let detailRaw = '';
    if (!el) {
        outcomeRaw = 'stale';
        detailRaw = `resolve(${ref}) = null`;
    } else {
        const connected = el.isConnected;
        const shown = isShown(el);
        const id = el.closest('[data-id]')?.getAttribute('data-id');
        outcomeRaw = connected && shown ? (id === sc.expected ? 'success' : 'mis-target') : 'stale';
        detailRaw = `resolve(${ref}) → ${id ?? '?'} connected=${connected} shown=${shown}`;
    }
    // ② 重新 capture 后再按名字找
    const cap2 = s.capture();
    const found = s.find(sc.slName, sc.slRole ?? null);
    let outcomeFind: Outcome;
    let detailFind: string;
    if (!found) {
        outcomeFind = 'not-found';
        detailFind = `find(${sc.slName}, ${sc.slRole ?? 'null'}) = null`;
    } else {
        const id = found.closest('[data-id]')?.getAttribute('data-id') ?? '?';
        outcomeFind = id === sc.expected ? 'success' : 'mis-target';
        detailFind = `find → ${id}`;
    }
    const extra: TrialResult[] = [];
    if (sc.name.startsWith('S6')) {
        reset(sc.html);
        const si = createSightline({ refs: true, infer: true });
        const ci = si.capture();
        const txt = ci?.text ?? '';
        const listed = txt.includes(sc.slName);
        extra.push({
            strategy: 'Sightline(infer:true)',
            outcome: listed ? 'success' : 'not-found',
            detail: listed ? `快照列了「${sc.slName}」` : `快照没列「${sc.slName}」`,
            ms: ci?.stats.ms,
            chars: txt.length,
        });
    }
    return [
        { strategy: 'Sightline(resolve ref)', outcome: outcomeRaw, detail: detailRaw, ms, chars },
        {
            strategy: 'Sightline(find name)',
            outcome: outcomeFind,
            detail: `${detailFind}; recapture chars=${cap2?.text.length ?? 0}`,
            ms,
            chars,
        },
        ...extra,
    ];
}

async function runCustom(sc: Scenario): Promise<TrialResult[]> {
    const out: TrialResult[] = [];
    for (const { tag, loc } of sc.locators) {
        reset(sc.html);
        const t0 = performance.now();
        // 快照阶段：解析初始 locator（拿到"快照时的目标"）
        const pre = resolveLoc(loc);
        const ms = performance.now() - t0;
        if (pre.status !== 'found') {
            out.push({ strategy: `Locator(${tag})`, outcome: pre.status === 'ambiguous' ? 'ambiguous' : 'not-found', detail: `初始解析 ${pre.status}`, ms });
            continue;
        }
        await sc.mutate();
        // 执行阶段：重新解析（Locator 是条件，不是元素）
        const post = resolveLoc(loc);
        if (post.status === 'found' && post.el) {
            const id = post.el.closest('[data-id]')?.getAttribute('data-id') ?? '?';
            out.push({ strategy: `Locator(${tag})`, outcome: id === sc.expected ? 'success' : 'mis-target', detail: `解析到 ${id}`, ms });
        } else if (post.status === 'ambiguous') {
            out.push({ strategy: `Locator(${tag})`, outcome: 'ambiguous', detail: `${post.count} 个候选，拒绝执行`, ms });
        } else if (post.status === 'stale') {
            out.push({ strategy: `Locator(${tag})`, outcome: 'stale', detail: '元素存在但不可见（aria-hidden/inert）', ms });
        } else {
            out.push({ strategy: `Locator(${tag})`, outcome: 'not-found', detail: '重解析找不到', ms });
        }
    }
    return out;
}

async function runAll(): Promise<ScenarioResult[]> {
    const all: ScenarioResult[] = [];
    for (const sc of scenarios) {
        const results: TrialResult[] = [];
        results.push(await runPc(sc));
        results.push(...(await runSightline(sc)));
        results.push(...(await runCustom(sc)));
        all.push({ scenario: sc.name, results });
    }
    return all;
}

// 供 Node 侧调用
(window as unknown as { __exp: { runAll: typeof runAll; PageController: typeof PageController } }).__exp = { runAll, PageController };
