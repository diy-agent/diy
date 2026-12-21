// context.ts —— 结构化上下文机制（可复用）：把「一节一节现算的 vars」拼成
// @diy-agent/context 的 YAML 信封（help + vars），并提供步间增量。
//
// 机制归 @diy-agent/context（ContextSession）；这里只做**宿主可配置的装配面**：
//   const ctx = createAgentContext({ sections: [{ key: 'identity', value: () => '…' }, …] });
//   ctx.system() → system YAML 信封；ctx.step()/commit() → 每步增量；ctx.snapshot() → UI 视图。
//
// 缺省 schema 由 sections 自动生成（每节 z.unknown().optional()）；宿主也可传自己的 zod schema。

import { z } from 'zod';

import {
    createContextSession,
    DEFAULT_PRESENTATION_STRATEGY,
    type ContextProvider,
    type ContextSession,
    type SchemaDoc,
} from '@diy-agent/context';

export interface AgentContextSection {
    /** 变量树里的根键（如 identity / skills / mounts） */
    key: string;
    /** 现算当前值（无状态；undefined / null = 本节缺席） */
    value(): unknown;
    /** 结构说明（进信封 help 段；缺省不写 help） */
    help?: SchemaDoc;
}

export interface AgentContextOptions {
    sections: readonly AgentContextSection[];
    /** 静态前缀（identity / rules…）；与信封拼成 system */
    instructions?: string | (() => string);
    /** 可选自定义契约；缺省按 sections 自动生成 */
    schema?: z.ZodObject<z.ZodRawShape>;
}

export interface AgentContextSession {
    /** 首轮 open 后的 system（YAML 信封）；之后逐字稳定 */
    system(): string;
    /** 本步变量增量文本（空串 = 无变化） */
    step(): string;
    /** 提交本步（成败都调；推进比较基准） */
    commit(): void;
    /** 丢快照，下次 system() 重建 */
    reset(): void;
    /** 当前变量树的值（UI / 调试用；还没 open 过 = undefined） */
    snapshot(): Record<string, unknown> | undefined;
}

export function createAgentContext(options: AgentContextOptions): AgentContextSession {
    const providers: ContextProvider[] = options.sections.map((section) => ({
        key: section.key,
        ...(section.help === undefined ? {} : { help: section.help }),
        provide: () => section.value(),
    }));
    const schema =
        options.schema ??
        z.object(Object.fromEntries(options.sections.map((section) => [section.key, z.unknown().optional()])));
    const prelude = typeof options.instructions === 'function' ? options.instructions() : options.instructions;
    const session: ContextSession = createContextSession({
        presentation: DEFAULT_PRESENTATION_STRATEGY,
        providers,
        schema,
        // 单元 = 各 section 的根键（增量按节比较；缺省会退回 diy2 的静态路径名单，自定义节会被滤掉）
        units: () => options.sections.map((section) => section.key),
        ...(prelude === undefined ? {} : { instructions: prelude }),
    });
    let opened = false;
    return {
        system(): string {
            if (!opened) {
                session.open();
                opened = true;
            }
            return session.system;
        },
        step(): string {
            if (!opened) {
                session.open();
                opened = true;
            }
            return session.step().user;
        },
        commit(): void {
            session.commit();
        },
        reset(): void {
            session.reset();
            opened = false;
        },
        snapshot(): Record<string, unknown> | undefined {
            const snap = session.snapshot;
            return snap === null ? undefined : { ...snap.tree.values };
        },
    };
}
