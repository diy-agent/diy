// analyze.ts — 静态分析（不渲染、不给任何数据）
//
// 用途（对应试验场的「变量 view」与 include 参数契约）：
//   1. 引用清单：这份模版引用了哪些 globals 路径、哪些动态路径、哪些 include、条件与循环
//   2. include 参数双向校验：传了没用的（unknown-arg）、用了没传的（missing-arg）
//   3. 打错字体检：条件名 / 参数名写错在这里就能发现，不必等渲染时静默为假

import type { ArgValue, Node } from './ast.js';
import type { Loc } from './errors.js';
import { CONTROL_ATTRS, parse, type ParseOptions } from './parser.js';

export interface PathRef {
    path: string;
    /** global = 无前缀（读 globals）；dynamic = . 前缀（读动态作用域） */
    scope: 'global' | 'dynamic';
    loc: Loc;
    /** 源码终点（起点 = loc.offset）——试验场按这个区间高亮模版 */
    end: number;
}

export interface IncludeRef {
    relpath: string;
    args: { name: string; value: ArgValue; loc: Loc }[];
    loc: Loc;
    end: number;
}

export interface ConditionRef {
    path: string;
    negate: boolean;
    loc: Loc;
    end: number;
}

export interface LoopRef {
    /** 循环变量名（:as） */
    as: string;
    source: string;
    loc: Loc;
    end: number;
}

/** 体检提示（不阻断渲染，但要显式报给作者） */
export interface LintIssue {
    message: string;
    loc: Loc;
}

/**
 * 变量契约（宿主声明，单一真源 = 注入数据的那一处）：
 * 让模版作者与静态检查都能回答"这个路径存在吗、是什么类型"。
 * 类型只分粗细（不建模数组元素类型）：够拦住 `:for` 拿标量、`{{}}` 插集合这两类笔误。
 */
export interface VarSpec {
    path: string;
    type: 'string' | 'number' | 'boolean' | 'array' | 'object';
    /** 给人看的说明（试验场「可用变量」view 显示） */
    desc?: string;
    /**
     * 该路径**可能缺席**（宿主 schema 里是可选变量，或其祖先可选）。
     * 引擎不据此放行/拒绝（缺了就是 undefined，走既有缺失语义）；它是给**宿主侧校验器**用的：
     * 「声明了、这次却没有这个键」是合法状态，不该被当成"加了变量忘写契约"。
     */
    optional?: boolean;
    /**
     * 该路径是**动态键容器**（zod `z.record`）：真实键来自数据（如 claim 名），静态契约穷举不了。
     * 校验器对它的**子路径**改按前缀放行 —— 否则每个 claim 都会被判「契约里没有这个变量」。
     * 容器自身仍按 `object` 判（`{{facts.task}}` 插值照样报错）。
     */
    dynamicKeys?: boolean;
}

export interface AnalyzeOptions extends ParseOptions {
    /** 宿主变量契约：给了就做静态校验（未知路径 / :for 非集合 / 插值非标量） */
    vars?: VarSpec[];
}

export interface Analysis {
    /** 全部路径引用（含属性内插值） */
    paths: PathRef[];
    /** globals 首段名字（去重、出现顺序） */
    globals: string[];
    /** 动态变量名（去重、出现顺序） */
    dynamics: string[];
    includes: IncludeRef[];
    conditions: ConditionRef[];
    loops: LoopRef[];
    lint: LintIssue[];
}

/** 文本节点内的偏移 → 绝对行列（lint 定位用） */
function locIn(text: string, start: Loc, index: number): Loc {
    const before = text.slice(0, index);
    const lines = before.split('\n');
    return lines.length === 1
        ? { line: start.line, col: start.col + index, offset: start.offset + index }
        : {
              line: start.line + lines.length - 1,
              col: lines[lines.length - 1]!.length + 1,
              offset: start.offset + index,
          };
}

export function analyze(source: string, opts: AnalyzeOptions = {}): Analysis {
    const hints: LintIssue[] = [];
    const out = analyzeNodes(parse(source, { ...opts, onStyleHint: (message, loc) => hints.push({ message, loc }) }));
    out.lint.push(...hints);
    if (opts.vars) out.lint.push(...checkVars(out, opts.vars));
    return out;
}

/**
 * 契约静态校验（只在给了 vars 时跑）：
 *   1. 引用的 globals 路径必须在契约里（打错字在这里就报，不必等渲染抛错）
 *   2. `:for` 的源必须是数组或对象（拿标量迭代是笔误；对象按 key 迭代）
 *   3. 插值只能是标量：集合/对象要么迭代、要么取字段
 * 注意：循环源 / 条件 / include 参数位置**允许**是集合，不能按"插值"判。
 */
function checkVars(a: Analysis, vars: VarSpec[]): LintIssue[] {
    const byPath = new Map(vars.map((v) => [v.path, v]));
    // 动态键容器的子路径（`facts.task.<claim>` 之类）来自数据，静态契约穷举不了 → 按前缀放行
    const dynamicPrefixes = vars.filter((v) => v.dynamicKeys).map((v) => `${v.path}.`);
    // 这些位置上的路径是"当表达式用"（可以是集合），不算插值
    const asExpr = new Set<string>([
        ...a.loops.map((l) => l.source),
        ...a.conditions.map((c) => c.path),
        ...a.includes.flatMap((inc) => inc.args.flatMap((g) => (g.value.kind === 'expr' ? [g.value.path] : []))),
    ]);
    const out: LintIssue[] = [];
    const seen = new Set<string>();
    for (const p of a.paths) {
        if (p.scope !== 'global') continue;
        const spec = byPath.get(p.path);
        if (!spec) {
            if (dynamicPrefixes.some((pre) => p.path.startsWith(pre))) continue;
            if (seen.has(p.path)) continue;
            seen.add(p.path);
            out.push({
                message: `契约里没有这个变量：${p.path}（宿主注入清单见 registry 的 SYSTEM_VARS）`,
                loc: p.loc,
            });
            continue;
        }
        if ((spec.type === 'array' || spec.type === 'object') && !asExpr.has(p.path)) {
            out.push({
                message:
                    spec.type === 'array'
                        ? `{{${p.path}}} 是数组，不能直接插值：用 <template :for={{${p.path}}} :as="x"> 迭代（项 {{.x.value}}）`
                        : `{{${p.path}}} 是对象，不能直接插值：取具体字段（{{${p.path}.field}}），或 <template :for={{${p.path}}} :as="k"> 按 key 迭代（项 {{.k.key}} / {{.k.value}}）`,
                loc: p.loc,
            });
        }
    }
    for (const l of a.loops) {
        const spec = byPath.get(l.source);
        if (spec && spec.type !== 'array' && spec.type !== 'object') {
            out.push({
                message: `:for 的源必须是数组或对象，契约里 ${l.source} 是 ${spec.type}`,
                loc: l.loc,
            });
        }
    }
    return out;
}

export function analyzeNodes(nodes: Node[]): Analysis {
    const out: Analysis = { paths: [], globals: [], dynamics: [], includes: [], conditions: [], loops: [], lint: [] };
    const seenGlobal = new Set<string>();
    const seenDynamic = new Set<string>();

    const addPath = (path: string, loc: Loc, end: number): void => {
        if (path === '.') {
            out.paths.push({ path, scope: 'dynamic', loc, end });
            return;
        }
        if (path.startsWith('.')) {
            const head = path.slice(1).split('.')[0]!;
            out.paths.push({ path, scope: 'dynamic', loc, end });
            if (!seenDynamic.has(head)) {
                seenDynamic.add(head);
                out.dynamics.push(head);
            }
            return;
        }
        const head = path.split('.')[0]!;
        out.paths.push({ path, scope: 'global', loc, end });
        if (!seenGlobal.has(head)) {
            seenGlobal.add(head);
            out.globals.push(head);
        }
    };

    const walk = (list: Node[]): void => {
        for (const n of list) {
            switch (n.type) {
                case 'text':
                    // 普通文本里的 :name= —— 输出标签不解析，控制属性写在这里会原样漏进提示词
                    for (const m of n.value.matchAll(/(?:^|\s):([a-z][\w-]*)\s*=/g)) {
                        const name = m[1]!;
                        const known = (CONTROL_ATTRS as readonly string[]).includes(name);
                        out.lint.push({
                            message: known
                                ? `控制属性 :${name} 写在了普通文本/标签里，不会被解析，会原样进提示词。` +
                                  `请改用控制标记包裹：<template :${name}="…">…</template>`
                                : `疑似控制属性拼错：:${name}（已知：${CONTROL_ATTRS.map((c) => ':' + c).join('/')}）。` +
                                  `它会被当普通文本原样进提示词`,
                            loc: locIn(n.value, n.loc, m.index ?? 0),
                        });
                    }
                    break;
                case 'interp':
                    addPath(n.path, n.loc, n.end);
                    break;
                case 'tag':
                    walk(n.children);
                    break;
                case 'if':
                    addPath(n.path, n.loc, n.end);
                    out.conditions.push({ path: n.path, negate: n.negate, loc: n.loc, end: n.end });
                    walk(n.children);
                    break;
                case 'for':
                    addPath(n.source, n.loc, n.end);
                    out.loops.push({ as: n.as, source: n.source, loc: n.loc, end: n.end });
                    walk(n.children);
                    break;
                case 'include':
                    for (const a of n.args) {
                        if (a.value.kind === 'expr')
                            addPath(a.value.path, a.loc, a.loc.offset + a.name.length + 2 + a.value.path.length);
                        else {
                            walk(a.value.nodes);
                            // 迁移提示：值看起来是路径，但现在是字面量字符串（老写法 path=".f.path"）
                            const only =
                                a.value.nodes.length === 1 && a.value.nodes[0]!.type === 'text'
                                    ? a.value.nodes[0]!.value
                                    : undefined;
                            if (only !== undefined && /^(\.$|\.\w|[A-Za-z_$][\w$]*\.)/.test(only)) {
                                out.lint.push({
                                    message:
                                        `参数 ${a.name}="${only}" 看起来是路径，但它是字面量字符串。` +
                                        `要取值请写 ${a.name}={{${only}}}`,
                                    loc: a.loc,
                                });
                            }
                        }
                    }
                    out.includes.push({
                        relpath: n.relpath,
                        args: n.args.map((a) => ({ ...a })),
                        loc: n.loc,
                        end: n.end,
                    });
                    break;
            }
        }
    };

    walk(nodes);
    return out;
}

/**
 * 一份模版引用了哪些**动态名**（首段，去重）。
 * include 参数契约用它：参数名必须 ⊆ 这个集合，且这个集合里的每个名字都必须被传进来。
 */
export function collectDynamicRefs(nodes: Node[]): Set<string> {
    const set = new Set<string>();
    /** 本模版内被 :for 绑定的名字（含 index）——它们是循环变量，不是 include 参数 */
    let bound = new Set<string>();
    const add = (path: string): void => {
        if (!path.startsWith('.') || path === '.') return;
        const head = path.slice(1).split('.')[0]!;
        if (!bound.has(head)) set.add(head);
    };
    const walk = (list: Node[]): void => {
        for (const n of list) {
            switch (n.type) {
                case 'text':
                    break;
                case 'interp':
                    add(n.path);
                    break;
                case 'tag':
                    walk(n.children);
                    break;
                case 'if':
                    add(n.path);
                    walk(n.children);
                    break;
                case 'for': {
                    add(n.source);
                    const outer = bound;
                    bound = new Set([...outer, n.as]);
                    walk(n.children);
                    bound = outer;
                    break;
                }
                case 'include':
                    // 参数来源在**调用方**作用域求值，但被调模版看到的是 .name；这里只算本模版自身的引用
                    for (const a of n.args) {
                        if (a.value.kind === 'expr') add(a.value.path);
                        else
                            for (const sub of a.value.nodes) {
                                if (sub.type === 'interp') add(sub.path);
                            }
                    }
                    break;
            }
        }
    };
    walk(nodes);
    return set;
}
