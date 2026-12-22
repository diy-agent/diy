import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { load } from 'js-yaml';

import { instructionsOf, OUTPUT_CONVENTIONS } from '@diy-agent/agent';
import type { BatchFacts, RequirementFacts } from '@diy-agent/work';
import { buildChatSystemContext, createChatContext, dirsOfChat } from '../src/system-context';
import { clearWatchCache } from '../src/watch-cache';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'entity-ctx-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    clearWatchCache();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * 只取 `vars:` 之后的部分（变量树本体）。
 *
 * 为什么要剥（2026-12-09）：`help:` 段由 zod 派生，**描述的是可能出现的字段**，
 * 而不是本轮真出现了什么 —— 它里面必然写着 `AGENTS.md 链` / `task` / `requirements` 这些键名。
 * 断言「本轮没投某一节」只能看变量树；拿整份 system 判会永远为真（或永远为假）。
 */
function varsOf(system: string): string {
    const at = system.indexOf('\nvars:');
    return at < 0 ? system : system.slice(at);
}

function seedAgents(repo: string, text: string): void {
    writeFileSync(join(repo, 'AGENTS.md'), text);
}

function seedKb(repo: string, rel: string, desc: string, sections: Array<[string, string]>): void {
    const full = join(repo, '.diy', 'knowledge', rel);
    mkdirSync(join(full, '..'), { recursive: true });
    const body = sections.map(([name, text]) => `## ${name}\n\n${text}\n`).join('\n');
    writeFileSync(full, `---\ndesc: ${desc}\n---\n\n${body}`);
}

describe('buildChatSystemContext', () => {
    it('AGENTS.md 链 + 知识库索引都在（索引是 路径 → 说明 的 map）', async () => {
        const repo = tmp();
        seedAgents(repo, '仓库规则：改代码先开 worktree。');
        seedKb(repo, 'rule/dev.md', '开发规则', [['worktree', 'KB_BODY_ONLY']]);

        const text = buildChatSystemContext({ cwd: repo });
        expect(text).toContain('仓库规则：改代码先开 worktree。');
        expect(text).toContain('agent_md_chain:');
        // 路径即 key（map）
        expect(text).toContain('rule/dev.md:');
        expect(text).toContain('开发规则');
        // 索引不投正文
        expect(text).not.toContain('KB_BODY_ONLY');
    });

    it('api 清单：从 apiHelp 契约清单动态生成（域摘要 + 方法路径），不写死方法名', async () => {
        const apiHelp = [
            { path: 'chat.chat', desc: '发消息', mode: 'unary', groupDesc: '对话：发消息与等待' },
            { path: 'chat.wait', desc: '等新条目', mode: 'unary', groupDesc: '对话：发消息与等待' },
            { path: 'tasks.create', desc: '建任务', mode: 'unary' },
        ];
        const spec = { id: 'task:t-1', type: 'task', data: {} as Record<string, unknown> };
        const text = createChatContext({
            spec,
            cwd: tmp(),
            skillsRoot: join(tmp(), 'agents'),
            apiHelp: () => apiHelp as never,
        }).open().system;
        expect(text).toContain('api:');
        // 域摘要（来自清单项 groupDesc）+ 方法路径；没摘要的域退回纯路径
        expect(text).toContain('chat: "对话：发消息与等待 — chat.chat · chat.wait"');
        expect(text).toContain('tasks: tasks.create');
        // 契约里没有的不出现（不再写死「建任务 → api.tasks.create」这类静态配方）
        expect(text).not.toContain('recipes:');
        // 方法改名自动跟（不再手写方法路径）
        const renamed = createChatContext({
            spec,
            cwd: tmp(),
            skillsRoot: join(tmp(), 'agents'),
            apiHelp: () => [{ path: 'chat.create', desc: '改名后', mode: 'unary' }] as never,
        }).open().system;
        expect(renamed).toContain('chat.create');
        expect(renamed).not.toContain('tasks.create');
    });

    it('没有 deviceHome 时不读设备级库（不出现 scope=global）', async () => {
        const repo = tmp();
        seedKb(repo, 'rule/dev.md', '开发规则', [['a', 'x']]);
        const text = buildChatSystemContext({ cwd: repo });
        expect(text).toContain('rule/dev.md:');
    });

    it('deviceHome 给了就读设备库，且 `DIY_HOME` 完全不参与', async () => {
        const repo = tmp();
        seedKb(repo, 'rule/dev.md', '开发规则', [['a', 'x']]);
        // 设备库：`<deviceHome>/knowledge`（seedKb 写的是 `<根>/.diy/knowledge`）
        const deviceRoot = tmp();
        seedKb(deviceRoot, 'tool/tool.md', '工具偏好（设备级）', [['cdp', 'CDP 走 playwright-cli attach']]);
        const saved = process.env['DIY_HOME'];
        // 脏值：diy2 实例里 `DIY_HOME` = 实例数据根（实测 `~/.diy/diy2`），旧实现拿它算设备根
        process.env['DIY_HOME'] = join(tmp(), 'instance-home');
        try {
            const text = buildChatSystemContext({ cwd: repo, deviceHome: join(deviceRoot, '.diy') });
            expect(text).toContain('tool/tool.md:');
            expect(text).toContain('工具偏好（设备级）');
        } finally {
            if (saved === undefined) delete process.env['DIY_HOME'];
            else process.env['DIY_HOME'] = saved;
        }
    });

    it('折叠索引保留前几个文件名：目录里有什么看得见（不再只剩「N 个文件」）', async () => {
        const repo = tmp();
        seedKb(repo, 'app/alpha.md', 'A', [['a', 'x']]);
        seedKb(repo, 'app/beta.md', 'B', [['b', 'x']]);
        seedKb(repo, 'app/gamma.md', 'C', [['c', 'x']]);
        const text = buildChatSystemContext({ cwd: repo });
        expect(text).toContain('app/:');
        expect(text).toContain('alpha');
    });

    it('cwd 下的 `.diy/knowledge` 是设备库的 symlink 时，只算一份（scope=global）', async () => {
        const base = tmp();
        const kbReal = join(base, 'devhome', 'knowledge');
        mkdirSync(join(kbReal, 'tool'), { recursive: true });
        writeFileSync(join(kbReal, 'tool', 'tool.md'), '---\ndesc: 设备工具\n---\n\n## cdp\n\n走 CDP\n');
        const cwd = join(base, 'home');
        mkdirSync(join(cwd, '.diy'), { recursive: true });
        // 家目录下的兼容 symlink：`~/.diy/knowledge` → 设备库（2026-11-26 迁移后就是这么留的）
        symlinkSync(kbReal, join(cwd, '.diy', 'knowledge'));

        const text = buildChatSystemContext({ cwd, deviceHome: join(base, 'devhome') });
        // 同一份文件只算一条（symlink 不会被当成另一个项目库重复列）
        expect(varsOf(text).match(/tool\/tool\.md/g)?.length).toBe(1);
    });

    it('空目录：没有链/知识库，但 diy / cwd 仍在信封里', async () => {
        const text = buildChatSystemContext({ cwd: tmp() });
        expect(text).toContain('vars:');
        // help 里一定有 `AGENTS.md 链` 这类字段说明（见 varsOf 的注释），所以剥掉再判
        expect(varsOf(text)).not.toContain('AGENTS.md');
    });
});

describe('identity 节（u28：从 system 顶层搬回 vars.identity，人物名 + 行为指令一个字符串）', () => {
    it('identity 选项 → vars.identity 含身份句与人物指令', async () => {
        const ctx = createChatContext({
            spec: { id: 'task:t-id', type: 'task', data: { title: '身份测试' } },
            cwd: tmp(),
            identity: () => ({ name: '小满', persona: '产品视角。' }),
            skillsRoot: join(tmp(), 'skills'),
        });
        const system = ctx.open().system;
        expect(system).toContain('vars:');
        expect(system).toContain('你是「小满」，这个实体的专属 bot。');
        expect(system).toContain('产品视角。');
    });

    it('没有 identity 选项（或名字空）→ 整节缺席', async () => {
        const ctx = createChatContext({
            spec: { id: 'task:t-id2', type: 'task', data: { title: '无身份' } },
            cwd: tmp(),
            skillsRoot: join(tmp(), 'skills'),
        });
        expect(ctx.open().system).not.toContain('你是「');
    });
});

describe('模版节 guard（u28 找回；rules 按 u21 分流进 ~/AGENTS.md，diy2 不再投）', () => {
    it('vars 里有 guard 正文；rules 不单投（provider 在 @diy-agent/tools）', async () => {
        const text = buildChatSystemContext({ cwd: tmp() });
        expect(text).toContain('  guard: |-');
        expect(text).toContain('生产实例（数据根 ~/.diy2）等于宿主，绝不可杀');
        expect(text).not.toContain('  rules: |-');
    });
});

describe('createChatContext：任务字段是变量单元（改字段不重建 system）', () => {
    it('任务 module/state 进 system；改一个字段只走 user 增量', async () => {
        const repo = tmp();
        seedAgents(repo, '仓库规则：改代码先开 worktree。');
        const skillsRoot = join(tmp(), 'skills');
        const spec = {
            id: 'task:t-1',
            type: 'task',
            data: { title: '任务一', status: 'open', module: '第一版模块' } as Record<string, unknown>,
        };
        const ctx = createChatContext({ spec, cwd: repo, skillsRoot });

        const open = ctx.open();
        expect(open.system).toContain('task:');
        expect(open.system).toContain('第一版模块');
        expect(open.system).toContain('state: open');

        // 首轮：没有变化 ⇒ 不产增量（system 里已经是全量）
        expect(ctx.step().user).toBe('');
        ctx.commit();

        spec.data['module'] = '第二版模块';
        const step = ctx.step();
        expect(step.delta?.paths).toContain('task.module');
        expect(step.user).toContain('第二版模块');
        expect(ctx.system).toBe(open.system); // system 逐字不动
        ctx.commit();
    });

    it('改回去也成立：title/module 往返两次，system 始终逐字不变、每次增量都非空（u3 c2）', async () => {
        const repo = tmp();
        const spec = {
            id: 'task:t-1',
            type: 'task',
            data: { title: '任务一', status: 'open', module: '第一版模块' } as Record<string, unknown>,
        };
        const ctx = createChatContext({ spec, cwd: repo, skillsRoot: join(tmp(), 'skills') });
        const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
        const opened = ctx.open();
        const h0 = hash(opened.system);
        ctx.step();
        ctx.commit();

        // title + module 一起改（两个单元，一次增量）
        spec.data['title'] = '任务二';
        spec.data['module'] = '第二版模块';
        const forward = ctx.step();
        expect(forward.user).not.toBe('');
        expect(forward.user).toContain('任务二');
        expect(hash(ctx.system)).toBe(h0);
        ctx.commit();

        // 改回去：同样不重算 system，且增量非空（不能因为「值回到原样」就吞掉）
        spec.data['title'] = '任务一';
        spec.data['module'] = '第一版模块';
        const back = ctx.step();
        expect(back.user).not.toBe('');
        expect(back.user).toContain('任务一');
        expect(hash(ctx.system)).toBe(h0);
    });

    it('老任务只有 desc 时标题兜底（标题与描述合并前落的数据）', async () => {
        const repo = tmp();
        const ctx = createChatContext({
            spec: { id: 'task:t-old', type: 'task', data: { status: 'open', desc: '旧的一句话描述' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
        });
        // 合并后名字只住在 data.title；老数据没迁，读的时候用 desc 顶上
        expect(ctx.open().system).toContain('title: "旧的一句话描述"');
    });

    it('非 task 房间不投 task 节（不造空串冒充）', async () => {
        const repo = tmp();
        const ctx = createChatContext({
            spec: { id: 'proj:diy', type: 'project', data: { name: 'diy' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
        });
        // 同上：顶层键在 `vars:` 下缩进两格；写 `\ntask:` 永远为真 = 白测。
        // 再剥掉 help 段：那里**必然**有 `task` 的字段说明，不剥就是「测 help 有没有写全」而不是「投没投值」
        expect(varsOf(ctx.open().system)).not.toContain('  task:');
    });

    it('docs 索引：docs 根下一级目录 / 根 md 文件各占一个 key（不只 plans）', async () => {
        const repo = tmp();
        mkdirSync(join(repo, 'docs', 'plans'), { recursive: true });
        writeFileSync(join(repo, 'docs', 'plans', 'a.md'), '# A');
        mkdirSync(join(repo, 'docs', 'standards'), { recursive: true });
        writeFileSync(join(repo, 'docs', 'standards', 's1.md'), '# S1');
        writeFileSync(join(repo, 'docs', 'agents.md'), '# 协作文档');
        const text = buildChatSystemContext({ cwd: repo });
        expect(text).toContain('docs:');
        expect(text).toContain('plans:');
        expect(text).toContain('standards:');
        expect(text).toContain('agents.md:');
        expect(text).toContain('1 篇');
        expect(text).toContain('协作文档');
        // 逐篇文件不再进 system（篇数多大就多大，逐篇用 fd / read 去看）
        expect(varsOf(text)).not.toContain('a.md');
    });

    it('journal：最近记录进 vars；追加只走 journal 增量', async () => {
        const repo = tmp();
        const entries = [{ seq: 1, at: Date.now(), kind: 'decision' as const, text: '选了 A' }];
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            journal: () => entries,
        });
        const open = ctx.open();
        expect(open.system).toContain('选了 A');
        expect(open.system).toContain('kind: decision');
        // 2026-12-21 用户：日志时间要是用户时区可读时间（`YYYY-MM-DD HH:mm`），不是 ISO 数字串
        expect(open.system).toMatch(/at: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
        expect(open.system).not.toMatch(/at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);

        ctx.step();
        ctx.commit();
        entries.push({ seq: 2, at: Date.now(), kind: 'pitfall' as const, text: 'B 会炸' });
        const step = ctx.step();
        expect(step.delta?.paths).toContain('journal');
        expect(step.user).toContain('B 会炸');
        expect(ctx.system).toBe(open.system);
    });

    it('batches：未完成批次以 map 注入（key = 批号）；requirements 只剩 counts 汇总', async () => {
        const repo = tmp();
        const facts: RequirementFacts[] = [
            { id: 'u1', requirement: '第一步', status: 'open', seq: 1 },
            { id: 'u2', requirement: '第二步', status: 'done', seq: 2 },
            { id: 'u3', requirement: '已收的', status: 'closed', seq: 3 },
        ];
        const batches: BatchFacts[] = [
            {
                id: '1',
                title: '当前批',
                status: 'in_progress',
                requirements: ['u1', 'u2'],
                plan: '先改数据层',
                todos: [{ id: 'c1', text: '表建好', done: false }],
                accept: '',
                invariant: '',
                git: { worktree: '', branch: '', pr: '' },
                memo: '记一笔',
                notes: [],
            },
            {
                id: '2',
                title: '准备批',
                status: 'not_started',
                requirements: [],
                plan: '',
                todos: [],
                accept: '',
                invariant: '',
                git: { worktree: '', branch: '', pr: '' },
                notes: [],
            },
            {
                id: '3',
                title: '已收批',
                status: 'closed',
                requirements: [],
                plan: '',
                todos: [],
                accept: '',
                invariant: '',
                git: { worktree: '', branch: '', pr: '' },
                notes: [],
            },
        ];
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            requirements: () => ({ requirements: facts, batches }),
        });
        const system = ctx.open().system;
        expect(system).toContain('batches:');
        expect(system).toContain('当前批');
        expect(system).toContain('先改数据层');
        expect(system).toContain('记一笔');
        expect(system).toContain('准备批');
        // 已收批不进上下文；旧的待选池字段也没有了
        expect(system).not.toContain('已收批');
        expect(system).not.toContain('pool:');
        expect(system).toContain('requirements:');
        expect(system).toContain('counts:');
    });

    it('空账本：batches / requirements 两节都缺席（不造空壳冒充）', async () => {
        const repo = tmp();
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            requirements: () => ({ requirements: [], batches: [] }),
        });
        // 变量树顶层都在 `vars:` 下，所以缩进两格才是真断言（写 `\nrequirements:` 永远为真 = 白测）
        const vars = varsOf(ctx.open().system);
        expect(vars).not.toContain('  requirements:');
        expect(vars).not.toContain('  batches:');
    });

    it('batches：改一批只走那一批的增量（map 单元），system 逐字不动', async () => {
        const repo = tmp();
        const facts: RequirementFacts[] = [
            { id: 'u1', requirement: '第一步', status: 'open', seq: 1 },
            { id: 'u2', requirement: '第二步', status: 'open', seq: 2 },
        ];
        const batches: BatchFacts[] = [
            {
                id: '1',
                title: '一批',
                status: 'in_progress',
                requirements: ['u1', 'u2'],
                plan: '',
                todos: [],
                accept: '',
                invariant: '',
                git: { worktree: '', branch: '', pr: '' },
                notes: [],
            },
        ];
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            requirements: () => ({ requirements: facts, batches }),
        });
        const open = ctx.open();
        expect(open.system).toContain('第一步');

        ctx.step();
        ctx.commit();
        // 改这批的一个字段（memo）→ 只有 `batches.1` 这一单元变；requirements 汇总不变
        batches[0] = { ...batches[0]!, memo: '更新了' };
        const step = ctx.step();
        expect(step.delta?.paths).toContain('batches.1');
        expect(step.user).toContain('更新了');
        expect(step.delta?.paths).not.toContain('requirements');
        expect(ctx.system).toBe(open.system);
    });

    it('chat.members：成员名进 vars；成员变化只走 chat.members 增量', async () => {
        const repo = tmp();
        const members = [{ id: 'bot-1', name: '小满', key: '小满', main: true }];
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            members: () => members,
        });
        const open = ctx.open();
        expect(open.system).toContain('members:');
        expect(open.system).toContain('小满');

        ctx.step();
        ctx.commit();
        members.push({ id: 'bot-2', name: 'diy', key: 'diy', main: false });
        const step = ctx.step();
        expect(step.delta?.paths).toContain('chat.members');
        expect(step.user).toContain('diy');
        expect(ctx.system).toBe(open.system);
    });

    it('self：开段那一刻缺席（system 里没有它），有了用量只走 self 增量', async () => {
        const repo = tmp();
        // 模拟 session 那边的取数：先没有（一步都没跑），再给一个
        let self: { window?: { used: number; limit: number; ratio: number } } | undefined;
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            self: () => self as never,
        });
        const open = ctx.open();
        // ★ 关键：self 是「每步都变」的单元，**绝不能冻进 system 快照** —— 否则每步都要
        //   发一条增量去纠正那个过期的值。它只在 user 增量里出现。
        expect(varsOf(open.system)).not.toContain('  self:');

        // 首步：一步还没跑过 ⇒ 空增量（与未接入前逐字一致）
        expect(ctx.step().user).toBe('');
        ctx.commit();

        self = { window: { used: 52000, limit: 200000, ratio: 26 } };
        const step = ctx.step();
        expect(step.delta?.paths).toEqual(['self']);
        expect(step.user).toContain('ratio: 26');
        expect(ctx.system).toBe(open.system);
        ctx.commit();

        // 再变一次 → 再一条；system 依旧逐字不动（前缀缓存不破）
        self = { window: { used: 61000, limit: 200000, ratio: 30.5 } };
        const again = ctx.step();
        expect(again.delta?.paths).toEqual(['self']);
        expect(again.user).toContain('30.5');
        expect(ctx.system).toBe(open.system);
    });
});

describe('instructionsOf', () => {
    it('整份是 YAML：context / tools / conventions 各占顶层键（identity / persona 已搬进 vars.identity）', async () => {
        const text = instructionsOf({});
        expect(load(text)).toEqual({
            tools: { general: '回答简洁；需要时间时调用 get_time 工具。' },
            conventions: OUTPUT_CONVENTIONS,
        });
    });

    it('tools 是结构化 map（键 = 主题）；旧单串包成 general', async () => {
        const text = instructionsOf({ toolsHint: { files: 'F', ask: 'A' } });
        const parsed = load(text) as Record<string, unknown>;
        expect(parsed['tools']).toEqual({ files: 'F', ask: 'A' });
        expect(load(instructionsOf({ toolsHint: 'T' }))['tools']).toEqual({ general: 'T' });
    });

    it('systemContext（上下文信封 YAML）接在静态段之后，整份仍可解析', async () => {
        const envelope = 'help:\n  about: RULES\nvars:\n  task:\n    state: open';
        const text = instructionsOf({ systemContext: envelope, toolsHint: { files: 'F' } });
        expect(load(text)).toEqual({
            tools: { files: 'F' },
            conventions: OUTPUT_CONVENTIONS,
            help: { about: 'RULES' },
            vars: { task: { state: 'open' } },
        });
    });

    it('systemNote 进顶层 context: 块标量；空时不投该键', async () => {
        const text = instructionsOf({ systemNote: '当前处于「数据迁移态」。\n待迁移 2 项' });
        const parsed = load(text) as Record<string, unknown>;
        expect(parsed['context']).toBe('当前处于「数据迁移态」。\n待迁移 2 项');
        expect(load(instructionsOf({ systemNote: '  ' }))['context']).toBeUndefined();
    });

    it('输出约定里钉住最要紧的一条：地址要裸写、别裹强调/反引号/中文括号', async () => {
        // 依据 `rule/deliver#address-form`：裹了就是 about:blank#blocked（2026-11-30 实测）
        expect(OUTPUT_CONVENTIONS).toContain('裸 URL 单独一行');
        expect(OUTPUT_CONVENTIONS).toContain('中文括号');
        expect(OUTPUT_CONVENTIONS).toContain('用途与怎么停');
    });
});

describe('dirs 节：目录三层（##213/214）', () => {
    it('任务房：项目目录 / 专属目录 / 工作目录三项都投', async () => {
        const ctx = createChatContext({
            spec: { id: 'task:t-dirs', type: 'task', data: { title: '带目录的任务' } },
            cwd: '/repo/worktrees/46-dirs',
            dirs: { project: '/repo/main', home: '/home/tasks/2026-12-08/t-dirs' },
            skillsRoot: join(tmp(), 'skills'),
        });
        const system = ctx.open().system;
        expect(system).toContain('dirs:');
        expect(system).toContain('/repo/main');
        expect(system).toContain('/home/tasks/2026-12-08/t-dirs');
        expect(system).toContain('/repo/worktrees/46-dirs');
    });

    it('没有项目 / 专属目录时只剩 workdir（不造空串冒充）', async () => {
        const repo = tmp();
        const ctx = createChatContext({
            spec: { id: 'project:p-1', type: 'project', data: {} },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
        });
        const system = ctx.open().system;
        expect(system).toContain('workdir:');
        expect(system).not.toContain('project: ');
    });

    it('dirsOfChat：任务房直接读自己快照好的 data；没有字段就整项不给', async () => {
        expect(dirsOfChat({ spec: { id: 'task:t-2', type: 'task', data: { dir: '/repo/x' } } })).toEqual({
            project: '/repo/x',
        });
        expect(dirsOfChat({ spec: { id: 'task:t-3', type: 'task', data: {} } })).toEqual({});
    });
});


describe('skills 节：索引是 名字 → 说明 map（2026-12-16）', () => {
    it('技能索引是 名字 → 说明 的 map（技能名即 key，不再带 location）', async () => {
        const repo = tmp();
        // globalRoot 下扫 `skills/` 子目录（见 skillRoots）：`<globalRoot>/skills/<名>/SKILL.md`
        const skillsRoot = join(tmp(), 'agents');
        const dir = join(skillsRoot, 'skills', 'demo-skill');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, 'SKILL.md');
        writeFileSync(file, '---\nname: demo-skill\ndescription: 演示用技能\n---\n\n正文\n');

        const spec = { id: 'task:t-1', type: 'task', data: {} as Record<string, unknown> };
        const text = createChatContext({ spec, cwd: repo, skillsRoot }).open().system;

        // 技能名即 key（map）；值是一句说明
        expect(text).toContain('demo-skill:');
        expect(text).toContain('演示用技能');
        // 全文走 skill 工具按名字取，索引里不再带文件路径
        expect(text).not.toContain('location:');
        expect(readFileSync(file, 'utf8')).toContain('正文');
    });
});
