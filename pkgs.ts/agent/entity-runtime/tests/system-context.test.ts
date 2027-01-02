import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { instructionsOf, OUTPUT_CONVENTIONS, staticSectionsOf } from '@diy-agent/agent';
import { bundledSkillsDir, createSkillCatalog, diyInstalledSkillsDir, installBundledSkills } from '@diy-agent/skills';
import type { WorkItemFacts } from '@diy-agent/work';
import { defaultFlowCatalog } from '@diy-agent/protocol';
import { buildChatSystemContext, createChatContext, dirsOfChat } from '../src/system-context';
import { docMountKeyOf, writeDocMountPaths } from '../src/docs-mounts';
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
 * 而不是本轮真出现了什么 —— 它里面必然写着 `AGENTS.md 链` / `task` / `workItems` 这些键名。
 * 断言「本轮没投某一节」只能看变量树；拿整份 system 判会永远为真（或永远为假）。
 */
function sysOf(system: string): Record<string, unknown> {
    return JSON.parse(system) as Record<string, unknown>;
}

/** 各单元的 vars 合并成一张（只取值、不取 help）—— 2026-12-27 起顶层 = 单元 {help?, vars} */
function varsOf(system: string): string {
    return JSON.stringify(varsDocOf(system));
}

function varsDocOf(system: string): Record<string, unknown> {
    const sys = sysOf(system) as Record<string, { vars?: unknown } | null>;
    const out: Record<string, unknown> = {};
    for (const [unit, node] of Object.entries(sys)) {
        if (node !== null && typeof node === 'object' && 'vars' in node) out[unit] = node.vars;
    }
    return out;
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
    it('AGENTS.md 链在 vars 里；kb 不默认挂（没配 .diy/mounts.yaml 就看不见）', async () => {
        const repo = tmp();
        seedAgents(repo, '仓库规则：改代码先开 worktree。');
        seedKb(repo, 'rule/dev.md', '开发规则', [['worktree', 'KB_BODY_ONLY']]);

        const text = buildChatSystemContext({ cwd: repo });
        expect(text).toContain('仓库规则：改代码先开 worktree。');
        expect(text).toContain('"agent_md_chain":');
        // 2026-12-22 批 10：kb 不再有专用索引 —— 没挂就不出现
        expect(varsOf(text)).not.toContain('.diy/knowledge');
        expect(text).not.toContain('KB_BODY_ONLY');
    });

    it('api 清单：从 apiHelp 契约清单动态生成（域摘要 + 方法路径），不写死方法名', async () => {
        const apiHelp = [
            { path: 'chat.chat', desc: '发消息', mode: 'unary', groupDesc: '对话：发消息与等待' },
            { path: 'chat.wait', desc: '等新条目', mode: 'unary', groupDesc: '对话：发消息与等待' },
            { path: 'works.create', desc: '建任务', mode: 'unary' },
        ];
        const spec = { id: 'task:t-1', type: 'task', data: {} as Record<string, unknown> };
        const text = createChatContext({
            spec,
            cwd: tmp(),
            skillsRoot: join(tmp(), 'agents'),
            apiHelp: () => apiHelp as never,
        }).open().system;
        expect(text).toContain('"api":');
        // 域摘要（来自清单项 groupDesc）+ 方法路径；没摘要的域退回纯路径
        expect(text).toContain('"chat":"对话：发消息与等待 — chat.chat · chat.wait"');
        expect(text).toContain('"works":"works.create"');
        // 契约里没有的不出现（不再写死「建任务 → api.tasks.create」这类静态配方）
        expect(text).not.toContain('"recipes"');
        // 方法改名自动跟（不再手写方法路径）
        const renamed = createChatContext({
            spec,
            cwd: tmp(),
            skillsRoot: join(tmp(), 'agents'),
            apiHelp: () => [{ path: 'chat.create', desc: '改名后', mode: 'unary' }] as never,
        }).open().system;
        expect(renamed).toContain('chat.create');
        expect(renamed).not.toContain('works.create');
    });

    it('空目录：没有链/知识库，但 diy / cwd 仍在信封里', async () => {
        const text = buildChatSystemContext({ cwd: tmp() });
        expect(text).toContain('"vars":');
        // help 里有 AGENTS.md 字段说明，剥掉 help 只看 vars：空目录没有 agent_md_chain 节
        expect(varsDocOf(text)).not.toHaveProperty('agent_md_chain');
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
        expect(system).toContain('"vars":');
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

describe('规则分层（Work #325 u1/u4）：app 规则在内置技能，system 只留极短引用', () => {
    it('guard 节只剩极短引用；保命契约全文在随包内置技能 diy-agent-guard', async () => {
        const text = buildChatSystemContext({ cwd: tmp() });
        expect(varsDocOf(text)).toHaveProperty('guard');
        // 规则正文不再常驻 system
        expect(text).not.toContain('生产实例（数据根 ~/.diy）等于宿主，绝不可杀 —— 杀了就是自杀');
        expect(text).toContain('diy-agent-guard');
        const skill = readFileSync(join(bundledSkillsDir(), 'diy-agent-guard', 'SKILL.md'), 'utf-8');
        expect(skill).toContain('生产实例（数据根 `~/.diy`）等于宿主');
        expect(text).not.toContain('"rules":');
    });

    it('内置规则技能自动装到 <diyhome>/.agents/skills/ 且能被 catalog（custom 目录）扫到', async () => {
        const home = tmp();
        await installBundledSkills({ home, roots: [bundledSkillsDir()], version: 'test' });
        const catalog = createSkillCatalog({
            cwd: tmp(),
            globalRoot: join(tmp(), 'global'),
            stopAt: home,
            bundledRoots: [],
            customDirs: [diyInstalledSkillsDir(home)],
        });
        const names = catalog.list().map((item) => item.name);
        for (const expected of [
            'diy-agent-guard',
            'diy-agent-output-conventions',
            'diy-agent-history',
            'diy-agent-jobs',
            'diy-agent-mounts',
            'diy-agent-workitems',
            'diy-agent-a2ui',
            'diy-agent-a2ui-composer',
        ]) {
            expect(names).toContain(expected);
        }
        expect(catalog.list().every((item) => item.source === 'custom')).toBe(true);
    });

    it('u4：用户规则链只读用户空间（<diyhome>/AGENTS.md 不掺进 agent_md_chain）', () => {
        const repo = tmp();
        const home = tmp();
        seedAgents(repo, 'USER_RULE_TEXT');
        writeFileSync(join(home, 'AGENTS.md'), 'APP_RULE_TEXT');
        const text = createChatContext({
            spec: { id: 'task:t-chain', type: 'task', data: {} },
            cwd: repo,
            home,
            skillsRoot: join(tmp(), 'skills'),
        }).open().system;
        expect(text).toContain('USER_RULE_TEXT');
        expect(text).not.toContain('APP_RULE_TEXT');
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
        expect(open.system).toContain('"task":');
        expect(open.system).toContain('第一版模块');
        expect(open.system).toContain('"state":"open"');

        // 首轮：没有变化 ⇒ 不产增量（system 里已经是全量）
        expect(ctx.step().user).toBe('');
        ctx.commit();

        spec.data['module'] = '第二版模块';
        const step = ctx.step();
        expect(step.delta?.paths).toContain('task');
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
        expect(ctx.open().system).toContain('"title":"旧的一句话描述"');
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
        expect(varsOf(ctx.open().system)).not.toContain('"task"');
    });

    it('docs 挂载树：默认挂项目 docs，递归平铺 md（path → { size, desc }）', async () => {
        const repo = tmp();
        mkdirSync(join(repo, 'docs', 'plans'), { recursive: true });
        writeFileSync(join(repo, 'docs', 'plans', 'a.md'), '---\ndesc: 甲设计稿\n---\n\n# A\n');
        writeFileSync(join(repo, 'docs', 'testing.md'), '# 测试\n');
        writeFileSync(join(repo, 'docs', 'notes.txt'), '不是 md，不收\n');
        const text = buildChatSystemContext({ cwd: repo });
        const vars = varsDocOf(text)['docs'] as Record<string, Record<string, { size: number; desc: string }>> | undefined;
        const tree = vars?.[docMountKeyOf(join(repo, 'docs'))];
        expect(tree).toBeDefined();
        // 递归平铺（含子目录）、只收 .md
        expect(Object.keys(tree ?? {}).sort()).toEqual(['plans/a.md', 'testing.md']);
        // desc 只取 frontmatter：没有 desc → 字段整个不输出
        expect(tree?.['plans/a.md']?.desc).toBe('甲设计稿');
        expect(tree?.['testing.md']).not.toHaveProperty('desc');
        // size = 字节数
        expect(tree?.['plans/a.md']?.size).toBeGreaterThan(0);
        // 正文不进 system
        expect(text).not.toContain('# A');
    });

    it('挂载配置：.diy/mounts.yaml 里的目录进 docs 树（kb 也就是普通挂载目录）', async () => {
        const repo = tmp();
        seedKb(repo, 'rule/dev.md', '开发规则', [['worktree', 'KB_BODY_ONLY']]);
        // 没配 → kb 不挂
        expect(varsOf(buildChatSystemContext({ cwd: repo }))).not.toContain('.diy/knowledge');
        writeDocMountPaths(repo, ['.diy/knowledge']);
        // 不调 clearWatchCache：挂载签名变了 → provider 自己丢旧缓存 / 换 watcher（批 10 自审补）
        const text = buildChatSystemContext({ cwd: repo });
        const vars = varsDocOf(text)['docs'] as Record<string, Record<string, { size: number; desc: string }>> | undefined;
        expect(vars?.[docMountKeyOf(join(repo, '.diy/knowledge'))]?.['rule/dev.md']?.desc).toBe('开发规则');
        expect(text).not.toContain('KB_BODY_ONLY');
    });

    it('挂载根 key 用从家目录算的目录路径；目录不存在 / 没 md 的挂载不出现', async () => {
        const repo = tmp();
        writeDocMountPaths(repo, ['missing-dir', '../nowhere']);
        const text = buildChatSystemContext({ cwd: repo });
        // 默认 docs 不存在 + 自定义目录不存在 → 整节缺席
        expect(varsOf(text)).not.toContain('"docs"');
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
        expect(open.system).toContain('"kind":"decision"');
        // 2026-12-21 用户：日志时间要是用户时区可读时间（`YYYY-MM-DD HH:mm`），不是 ISO 数字串
        expect(open.system).toMatch(/at":\s*"\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
        expect(open.system).not.toMatch(/at":\s*"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);

        ctx.step();
        ctx.commit();
        entries.push({ seq: 2, at: Date.now(), kind: 'pitfall' as const, text: 'B 会炸' });
        const step = ctx.step();
        expect(step.delta?.paths).toContain('journal');
        expect(step.user).toContain('B 会炸');
        expect(ctx.system).toBe(open.system);
    });

    it('works：唯一账本上下文（进行中 Work map + 未 closed items + flow 视图）', async () => {
        const repo = tmp();
        const facts: WorkItemFacts[] = [
            { id: 'u1', workitem: '第一步', status: 'open', seq: 1, number: 1 },
            { id: 'u2', workitem: '第二步', status: 'done', seq: 2, number: 2 },
            { id: 'u3', workitem: '已收的', status: 'closed', seq: 3, number: 3 },
        ];
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            works: () => ({
                works: [
                    {
                        id: 'w1',
                        number: 1,
                        title: 'Work 一',
                        status: 'open',
                        flowId: 'normal',
                        flowCurrent: 'accept',
                        workItems: facts,
                    },
                ],
                catalog: defaultFlowCatalog(),
            }),
        });
        const system = ctx.open().system;
        const vars = varsOf(system);
        expect(vars).toContain('"works":');
        expect(vars).toContain('第一步');
        expect(vars).toContain('第二步');
        expect(vars).not.toContain('已收的');
        expect(vars).toContain('"counts":');
        expect(vars).toContain('"flow":');
        expect(vars).toContain('普通工作');
        expect(vars).not.toContain('"focused"');
        expect(vars).not.toContain('"workItems"');
        expect(vars).not.toContain('"work":');
        expect(vars).not.toContain('"batches"');
        expect(vars).not.toContain('"memo":');
    });

    it('空 works：整节缺席（不造空壳冒充）', async () => {
        const repo = tmp();
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            works: () => ({ works: [] }),
        });
        const vars = varsOf(ctx.open().system);
        expect(vars).not.toContain('"works"');
        expect(vars).not.toContain('"workItems"');
        expect(vars).not.toContain('"work":');
        expect(vars).not.toContain('"batches"');
    });

    it('works：按 work key 走增量（改哪条只发该 key），system 逐字不动', async () => {
        const repo = tmp();
        const facts: WorkItemFacts[] = [
            { id: 'u1', workitem: '第一步', status: 'open', seq: 1, number: 1 },
            { id: 'u2', workitem: '第二步', status: 'open', seq: 2, number: 2 },
        ];
        const other: WorkItemFacts[] = [{ id: 'x1', workitem: '另一个 Work', status: 'open', seq: 1, number: 1 }];
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            works: () => ({
                works: [
                    { id: 'w1', number: 1, title: 'Work 一', status: 'open', workItems: facts },
                    { id: 'w2', number: 2, title: 'Work 二', status: 'open', workItems: other },
                ],
            }),
        });
        const open = ctx.open();
        expect(open.system).toContain('第一步');

        ctx.step();
        ctx.commit();
        facts[0] = { ...facts[0]!, status: 'done' };
        const step = ctx.step();
        expect(step.delta?.paths).toEqual([expect.stringMatching(/^works\.vars\..*1/)]);
        expect(step.user).toContain('done');
        expect(step.user).not.toContain('另一个 Work');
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
        expect(open.system).toContain('"members":');
        expect(open.system).toContain('小满');

        ctx.step();
        ctx.commit();
        members.push({ id: 'bot-2', name: 'diy', key: 'diy', main: false });
        const step = ctx.step();
        expect(step.delta?.paths).toContain('chat');
        expect(step.user).toContain('diy');
        expect(ctx.system).toBe(open.system);
    });

    it('self：开段那一刻缺席（system 里没有它），有了用量只走 self 增量', async () => {
        const repo = tmp();
        // 模拟 session 那边的取数：先没有（一步都没跑），再给一个
        let self: { window?: { ratio: number } } | undefined;
        const ctx = createChatContext({
            spec: { id: 'task:t-1', type: 'task', data: { title: '任务一' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
            self: () => self as never,
        });
        const open = ctx.open();
        // ★ 关键：self 是「每步都变」的单元，**绝不能冻进 system 快照** —— 否则每步都要
        //   发一条增量去纠正那个过期的值。它只在 user 增量里出现。
        expect(varsOf(open.system)).not.toContain('"self"');

        // 首步：一步还没跑过 ⇒ 空增量（与未接入前逐字一致）
        expect(ctx.step().user).toBe('');
        ctx.commit();

        self = { window: { ratio: 26 } };
        const step = ctx.step();
        expect(step.delta?.paths).toEqual(['self']);
        expect(step.user).toContain('"ratio":26');
        expect(ctx.system).toBe(open.system);
        ctx.commit();

        // 再变一次 → 再一条；system 依旧逐字不动（前缀缓存不破）
        self = { window: { ratio: 30.5 } };
        const again = ctx.step();
        expect(again.delta?.paths).toEqual(['self']);
        expect(again.user).toContain('30.5');
        expect(ctx.system).toBe(open.system);
    });
});

describe('system 顶层键序（PR #1310 review nit 2）', () => {
    it('按单元名字典序，且不含重复的 tools / conventions（指令段不再顶到最前）', () => {
        const text = buildChatSystemContext({ cwd: tmp() });
        const keys = Object.keys(sysOf(text));
        expect(keys).toEqual([...keys].sort());
        // conventions / tools 都在（各 provider 出的），且各只出现一次
        expect(keys).toContain('conventions');
        expect(keys).toContain('tools');
        expect(keys.filter((k) => k === 'tools')).toHaveLength(1);
    });
});

describe('instructionsOf', () => {
    it('没传静态输入 ⇒ 原样返回 systemContext（不再凭空补默认 tools / conventions —— 它们现在是 provider）', async () => {
        expect(instructionsOf({})).toBe('');
        const envelope = JSON.stringify({
            agent_md_chain: { vars: { '~/AGENTS.md': { scope: '~', content: 'x' } } },
            conventions: { vars: OUTPUT_CONVENTIONS },
            tools: { vars: { general: 'T' } },
        });
        // 原样返回：键序与信封一致（不把 tools/conventions 顶到最前）
        expect(instructionsOf({ systemContext: envelope })).toBe(envelope);
    });

    it('tools 是结构化 map（键 = 主题）；旧单串包成 general', async () => {
        const text = instructionsOf({ toolsHint: { files: 'F', ask: 'A' } });
        const parsed = JSON.parse(text) as Record<string, unknown>;
        expect(parsed['tools']).toEqual({ files: 'F', ask: 'A' });
        expect((JSON.parse(instructionsOf({ toolsHint: 'T' })) as Record<string, unknown>)['tools']).toEqual({ general: 'T' });
    });

    it('systemContext（上下文信封 JSON）合进同一份对象，整份仍可解析', async () => {
        const envelope = JSON.stringify({ help: { about: 'RULES' }, vars: { task: { state: 'open' } } });
        const text = instructionsOf({ systemContext: envelope, toolsHint: { files: 'F' } });
        expect(JSON.parse(text)).toEqual({
            tools: { files: 'F' },
            conventions: OUTPUT_CONVENTIONS,
            help: { about: 'RULES' },
            vars: { task: { state: 'open' } },
        });
    });

    it('systemNote 进顶层 context: 块标量；空时不投该键', async () => {
        const text = instructionsOf({ systemNote: '当前处于「数据迁移态」。\n待迁移 2 项' });
        const parsed = JSON.parse(text) as Record<string, unknown>;
        expect(parsed['context']).toBe('当前处于「数据迁移态」。\n待迁移 2 项');
        expect(instructionsOf({ systemNote: '  ' })).toBe('');
    });

    it('输出约定全文在内置技能 diy-agent-output-conventions；system 里只剩极短引用', () => {
        expect(OUTPUT_CONVENTIONS).toContain('diy-agent-output-conventions');
        expect(OUTPUT_CONVENTIONS).not.toContain('结论先行，简单问题直接答');
        const skill = readFileSync(
            join(bundledSkillsDir(), 'diy-agent-output-conventions', 'SKILL.md'),
            'utf-8',
        );
        for (const rule of ['结论先行', '简单问题直接答', '短句', '小标题', '列表', '编号', '表格', 'ASCII', 'Mermaid']) {
            expect(skill).toContain(rule);
        }
        expect(skill).toContain('[显示快照](ref:<type>:<id>)');
        expect(skill).toContain('仓库内文件给相对路径');
    });

    it('输出约定里钉住最要紧的一条：地址要裸写、别裹强调/反引号/中文括号', async () => {
        // 依据 `rule/deliver#address-form`：裹了就是 about:blank#blocked（2026-11-30 实测）
        const skill = readFileSync(
            join(bundledSkillsDir(), 'diy-agent-output-conventions', 'SKILL.md'),
            'utf-8',
        );
        expect(skill).toContain('裸 URL 单独一行');
        expect(skill).toContain('中文括号');
        expect(skill).toContain('用途与怎么停');
    });
});

describe('dirs 节：目录三层（##213/214）', () => {
    it('任务房：项目目录 / 专属目录进 dirs，工作目录只在 cwd.path（不再重复 dirs.workdir）', async () => {
        const ctx = createChatContext({
            spec: { id: 'task:t-dirs', type: 'task', data: { title: '带目录的任务' } },
            cwd: '/repo/worktrees/46-dirs',
            dirs: { project: '/repo/main', home: '/home/tasks/2026-12-08/t-dirs' },
            skillsRoot: join(tmp(), 'skills'),
        });
        const system = ctx.open().system;
        const vars = varsDocOf(system) as {
            dirs?: { project?: string; home?: string; workdir?: string };
            cwd?: { path?: string };
        };
        expect(vars.dirs).toEqual({ project: '/repo/main', home: '/home/tasks/2026-12-08/t-dirs' });
        expect(vars.dirs?.workdir).toBeUndefined();
        expect(vars.cwd?.path).toBe('/repo/worktrees/46-dirs');
    });

    it('没有项目 / 专属目录 ⇒ dirs 整节缺席（工作目录只在 cwd.path，不造空串冒充）', async () => {
        const repo = tmp();
        const ctx = createChatContext({
            spec: { id: 'project:p-1', type: 'project', data: {} },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
        });
        const system = ctx.open().system;
        expect(varsDocOf(system)).not.toHaveProperty('dirs');
        expect((varsDocOf(system) as { cwd?: { path?: string } }).cwd?.path).toBe(repo);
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
        expect(text).toContain('"demo-skill":');
        expect(text).toContain('演示用技能');
        // 全文走 skill 工具按名字取，索引里不再带文件路径
        expect(text).not.toContain('"location":');
        expect(readFileSync(file, 'utf8')).toContain('正文');
    });
});

describe('cwd 节：目录不存在 / cwdInfo（2026-12-31 Work #304 u2）', () => {
    it('cwd 指向不存在的目录 → note 标「目录不存在」（不再装作正常）', () => {
        const repo = tmp();
        const missing = join(repo, 'gone-worktree');
        const ctx = createChatContext({
            spec: { id: 'worker:w-1', type: 'worker', data: {} },
            cwd: missing,
            skillsRoot: join(tmp(), 'skills'),
        });
        const system = ctx.open().system;
        expect(system).toContain(missing);
        expect(system).toContain('目录不存在');
    });

    it('cwdInfo 现取值（path/note/isFallback）原样进 cwd（不再重复 dirs.workdir）', () => {
        const repo = tmp();
        const ctx = createChatContext({
            spec: { id: 'worker:w-2', type: 'worker', data: {} },
            cwd: repo,
            cwdInfo: () => ({ path: repo, note: '目录不存在：/old（已随最新 worktree 更新）', isFallback: true }),
            skillsRoot: join(tmp(), 'skills'),
        });
        const system = ctx.open().system;
        expect(system).toContain('已随最新 worktree 更新');
        expect(system).toContain('"isFallback":true');
        expect((varsDocOf(system) as { cwd?: { path?: string } }).cwd?.path).toBe(repo);
        expect(varsOf(system)).not.toContain('"workdir"');
    });
});

describe('字段盘点清理（Work #328 u1）：死字段不再进信封', () => {
    it('cwd 不再有恒为 false 的 isAppDir；dirs 不再重复 cwd.path 的 workdir', () => {
        const repo = tmp();
        const ctx = createChatContext({
            spec: { id: 'task:t-dead', type: 'task', data: { title: '死字段' } },
            cwd: repo,
            skillsRoot: join(tmp(), 'skills'),
        });
        const system = ctx.open().system;
        const sys = sysOf(system) as Record<string, { help?: unknown; vars?: Record<string, unknown> }>;
        // cwd 的 schema help 与 value 都不再提 isAppDir（恒为 false，从未被消费）
        expect(JSON.stringify(sys['cwd'])).not.toContain('isAppDir');
        // dirs 不再带 workdir（与 cwd.path 永远同值 → 重复字段 + 双份增量）
        expect(JSON.stringify(sys['dirs'])).not.toContain('workdir');
    });

    it('chat 不再有从未产出的 recent 死字段（help 与 schema 契约里也没有）', () => {
        const ctx = createChatContext({
            spec: { id: 'task:t-chat', type: 'task', data: { title: '房间' } },
            cwd: tmp(),
            skillsRoot: join(tmp(), 'skills'),
            members: () => [{ id: 'b1', name: '#1', key: '#1', main: true }],
        });
        const sys = sysOf(ctx.open().system) as Record<string, { help?: unknown; vars?: Record<string, unknown> }>;
        expect(sys['chat']?.vars?.['members']).toBeDefined();
        // 这个节只有 members（recent 没有 provider 产出 → 属于过期 schema 残留）
        expect(JSON.stringify(sys['chat'])).not.toContain('recent');
    });
});
