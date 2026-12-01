/**
 * cli-parser.test.ts — parseArgv / generateHelp 行为锁定测试
 *
 * 直接测 _parser.ts 的两个纯函数（不经过 CliApp / 传输层），锁定参数解析与
 * help 生成的契约。这是 rpc-cli 架子的地基测试——改动 parser 必须过这里。
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpcSchema } from '../../src/core/rpc';
import { parseArgv, generateHelp, pathLikeValue } from '../../src/cli/_parser';

// 一个典型的 unary 命令：位置参数 title + 命名选项 --parent/-p --detail
// description 可含多行（首行作命令列表简介，完整显示在单命令 help）
const taskCreate = RpcSchema.unary({
  desc: '创建任务，写入 state.yaml。\n\n示例：\n  task create "标题" --subject <path>\n  task create "标题" --parent <uri>',
  input: {
    title: z.string().min(1, '标题不能为空').cliArg({ desc: '任务标题' }),
    subject: z.string().cliArg({ desc: '所属 subject 路径' }),
    parent: z.string().optional().cliOption({ short: 'p', desc: '父任务 URI' }),
    detail: z.string().optional().cliOption({ desc: '任务详情' }),
    done: z.boolean().default(false).cliOption({ desc: '标记完成' }),
    count: z.number().optional().cliOption({ desc: '数量' }),
  },
  output: z.object({ status: z.string() }),
});

// 路径参数：resolvePath 标记的字段按**调用方** cwd 解析成绝对路径。
// 动机（实测踩过）：命令的 handler 跑在 app 进程里，它的 cwd 是应用目录，
// 而入口脚本（diy.sh / bin/diy）都会先 cd 到应用目录再 exec —— 两重叠加后
// `cd /tmp && diy tool read a.txt` 会去应用目录找文件。解析必须发生在 CLI 侧。
const fileRead = RpcSchema.unary({
  desc: '读文件',
  input: {
    path: z.string().cliArg({ desc: '文件路径', resolvePath: true }),
    note: z.string().optional().cliOption({ desc: '备注' }),
    out: z.string().optional().cliOption({ desc: '输出路径', resolvePath: true }),
  },
  output: z.string(),
});

describe('parseArgv — resolvePath（路径参数按调用方 cwd 解析）', () => {
  it('相对路径 → 绝对路径（基准 = opts.cwd）', () => {
    const { input } = parseArgv(fileRead, ['src/a.ts'], { cwd: '/tmp/work' });
    expect(input.path).toBe('/tmp/work/src/a.ts');
  });

  it('绝对路径 → 原样（resolve 是恒等）', () => {
    const { input } = parseArgv(fileRead, ['/abs/b.ts'], { cwd: '/tmp/work' });
    expect(input.path).toBe('/abs/b.ts');
  });

  it('option 上的 resolvePath 同样生效', () => {
    const { input } = parseArgv(fileRead, ['a.ts', '--out', 'dist/c.js'], { cwd: '/tmp/work' });
    expect(input.out).toBe('/tmp/work/dist/c.js');
  });

  it('未标记的字段不受影响（普通字符串不当作路径）', () => {
    const { input } = parseArgv(fileRead, ['a.ts', '--note', 'some/relative/thing'], {
      cwd: '/tmp/work',
    });
    expect(input.note).toBe('some/relative/thing');
  });

  it('缺省 opts.cwd → 用 process.cwd()', () => {
    const { input } = parseArgv(fileRead, ['a.ts']);
    expect(input.path).toBe(`${process.cwd()}/a.ts`);
  });
});

describe('parseArgv — kebab 选项别名（camelCase 字段名的 CLI 惯例写法）', () => {
  // 选项名默认取字段名（TS 是 camelCase），但用户按 CLI 惯例敲 kebab：
  // 两种写法必须等价，且 help 里显示 kebab（否则用户只能从 help 抄出 camelCase）。
  const withCamel = RpcSchema.unary({
    desc: '含 camelCase 选项的命令',
    input: {
      byAgent: z.boolean().default(false).cliOption({ desc: '按 agent 汇总' }),
      someValue: z.string().optional().cliOption({ desc: '某值' }),
    },
    output: z.string(),
  });

  it('`--by-agent` 与 `--byAgent` 都解析到同一字段', () => {
    expect(parseArgv(withCamel, ['--by-agent']).input.byAgent).toBe(true);
    expect(parseArgv(withCamel, ['--byAgent']).input.byAgent).toBe(true);
    expect(parseArgv(withCamel, ['--some-value', 'x']).input.someValue).toBe('x');
    expect(parseArgv(withCamel, ['--someValue', 'x']).input.someValue).toBe('x');
  });

  it('help 里显示 kebab 形式', () => {
    const help = generateHelp(withCamel, 'demo');
    expect(help).toContain('--by-agent');
    expect(help).toContain('--some-value');
    expect(help).not.toContain('--byAgent');
  });
});

describe('parseArgv', () => {
  it('位置参数按序映射，命名选项独立', () => {
    const { input } = parseArgv(taskCreate, ['标题A', '/path/x', '--parent', 'uri:1']);
    expect(input).toMatchObject({
      title: '标题A',
      subject: '/path/x',
      parent: 'uri:1',
      done: false, // boolean 默认 false
    });
  });

  it('--flag=value 形式', () => {
    const { input } = parseArgv(taskCreate, ['t', 's', '--detail=正文']);
    expect(input).toMatchObject({ title: 't', subject: 's', detail: '正文' });
  });

  it('boolean flag 无值即置 true', () => {
    const { input } = parseArgv(taskCreate, ['t', 's', '--done']);
    expect(input.done).toBe(true);
  });

  it('短名 -p 映射', () => {
    const { input } = parseArgv(taskCreate, ['t', 's', '-p', 'uri:9']);
    expect(input.parent).toBe('uri:9');
  });

  it('数字字段预转 number', () => {
    const { input } = parseArgv(taskCreate, ['t', 's', '--count', '5']);
    expect(input.count).toBe(5);
  });

  it('--help 触发 helpRequested 且忽略其他', () => {
    const { helpRequested } = parseArgv(taskCreate, ['t', 's', '--help']);
    expect(helpRequested).toBe(true);
  });

  it('未知选项抛 CliParseError', () => {
    expect(() => parseArgv(taskCreate, ['t', 's', '--nope'])).toThrow(/Unknown option/);
  });

  it('缺少必填位置参数，zod 校验失败抛错', () => {
    expect(() => parseArgv(taskCreate, [])).toThrow();
  });
});

// ── inlineText 护栏（##338）：`--body` 的语义是文本，直觉是"传文件" ──
// 现场写法 `diy task edit <uri> --body /tmp/x.md` 会把路径串当正文**静默存下**、原正文丢失。
const inlineCmd = RpcSchema.unary({
  desc: '值必须是内联文本的命令',
  input: {
    body: z
      .string()
      .optional()
      .cliOption({
        inlineText: { fileOpt: '--body-file', textOpt: '--body-text' },
        desc: '内联正文',
      }),
  },
  output: z.string(),
});

describe('parseArgv — inlineText（形如单行文件路径即拒，##338）', () => {
  const tmpFile = (name: string, text = '文件内容'): string => {
    const dir = mkdtempSync(join(tmpdir(), 'diy-338-'));
    const f = join(dir, name);
    writeFileSync(f, text, 'utf-8');
    return f;
  };

  it('已存在的绝对路径 → CliParseError，文案给出 --body-file / --body-text', () => {
    const f = tmpFile('b.md');
    expect(() => parseArgv(inlineCmd, ['--body', f])).toThrow(/内联正文/);
    expect(() => parseArgv(inlineCmd, ['--body', f])).toThrow(/--body-file/);
    expect(() => parseArgv(inlineCmd, ['--body', f])).toThrow(/--body-text/);
  });

  it('相对路径按**调用方 cwd** 判存在（存在即拒）', () => {
    const f = tmpFile('rel338.md');
    const dir = f.slice(0, f.lastIndexOf('/'));
    expect(() => parseArgv(inlineCmd, ['--body', 'rel338.md'], { cwd: dir })).toThrow(/内联正文/);
    // 同一个值，cwd 换到别处（那里没有这个文件）→ 既不是路径形态也不是存在的文件 → 放行
    expect(parseArgv(inlineCmd, ['--body', 'rel338.md'], { cwd: tmpdir() }).input.body).toBe(
      'rel338.md',
    );
  });

  it('裸文件名（无分隔符）但确实存在 → 也拒（`--body AGENTS.md` 同型）', () => {
    const f = tmpFile('AGENTS.md');
    const dir = f.slice(0, f.lastIndexOf('/'));
    expect(() => parseArgv(inlineCmd, ['--body', 'AGENTS.md'], { cwd: dir })).toThrow(/内联正文/);
  });

  it('路径形态但文件不存在 → 同样拒（形态可疑就出声，不靠「文件在不在」）', () => {
    expect(() => parseArgv(inlineCmd, ['--body', '/tmp/diy-338-绝不存在的文件.md'])).toThrow(
      /该路径不存在/,
    );
    expect(() => parseArgv(inlineCmd, ['--body', './nope-338.md'])).toThrow(/内联正文/);
    expect(() => parseArgv(inlineCmd, ['--body', '~/nope-338.md'])).toThrow(/内联正文/);
  });

  it('含空白 / 多行 → 放行（整体不是单个路径 token 就不是误传文件名）', () => {
    expect(parseArgv(inlineCmd, ['--body', '见 /tmp/x.md 一节']).input.body).toBe(
      '见 /tmp/x.md 一节',
    );
    expect(parseArgv(inlineCmd, ['--body', '第一行\n/tmp/x.md']).input.body).toBe(
      '第一行\n/tmp/x.md',
    );
    expect(parseArgv(inlineCmd, ['--body', '普通正文']).input.body).toBe('普通正文');
    expect(parseArgv(inlineCmd, ['--body', '']).input.body).toBe('');
  });

  it('pathLikeValue 是纯函数：命中给 {abs, exists}，未命中给 null', () => {
    const f = tmpFile('c.md');
    expect(pathLikeValue(f, '/')).toEqual({ abs: f, exists: true });
    expect(pathLikeValue('内容 里有空格', '/')).toBeNull();
    expect(pathLikeValue('/tmp/diy-338-唯一名.md', '/')).toEqual({
      abs: '/tmp/diy-338-唯一名.md',
      exists: false,
    });
  });
});

describe('generateHelp', () => {
  it('渲染位置参数（Arguments 段）——占位符用字段名 + 类型后缀', () => {
    const h = generateHelp(taskCreate, 'task create', '创建任务');
    expect(h).toContain('创建任务');
    expect(h).toContain('Arguments:');
    expect(h).toContain('<title>'); // 字段名，非类型名
    expect(h).toContain('(string)'); // 类型后缀
    expect(h).toContain('任务标题');
  });

  it('渲染命名选项（Options 段）含短名/默认值/required', () => {
    const h = generateHelp(taskCreate, 'task create');
    expect(h).toContain('Options:');
    expect(h).toContain('-p, --parent');
    expect(h).toContain('任务详情');
    expect(h).toContain('--done');
    expect(h).toContain('(default: false)');
  });

  it('必填 option 标记 [required]', () => {
    const def = RpcSchema.unary({
      desc: 'x',
      input: {
        name: z.string().cliOption({ desc: '必填选项' }),
        opt: z.string().optional().cliOption({ desc: '可选' }),
      },
      output: z.object({ ok: z.boolean() }),
    });
    const h = generateHelp(def, 'test cmd');
    expect(h).toContain('[required]');
    // 可选 option 不带 required 标记
    const reqLine = h.split('\n').find((l) => l.includes('--name')) ?? '';
    expect(reqLine).toContain('[required]');
  });

  it('必填位置参数用尖括号，可选用方括号', () => {
    const h = generateHelp(taskCreate, 'task create');
    expect(h).toMatch(/<title>/);
    expect(h).toMatch(/<subject>/);
  });

  it('命令描述完整显示（含多行示例）', () => {
    const h = generateHelp(taskCreate, 'task create');
    expect(h).toContain('创建任务，写入 state.yaml。');
    expect(h).toContain('task create "标题" --subject <path>');
  });

  it('没写 cliArg/cliOption.desc 时回退到 zod 的 .describe()（说明只该有一份）', () => {
    const def = RpcSchema.unary({
      desc: 'x',
      input: {
        name: z.string().describe('来自 zod describe').cliArg({}),
        flag: z.string().optional().describe('也是 zod describe').cliOption({}),
      },
      output: z.object({ ok: z.boolean() }),
    });
    const h = generateHelp(def, 'test cmd');
    // ##53：apiHelp 读的是 `.describe()`，CLI help 若不回退就要同一个字段写两遍说明，迟早一边腐坏
    expect(h).toContain('来自 zod describe');
    expect(h).toContain('也是 zod describe');
  });

  it('显式 cliArg/cliOption.desc 优先于 zod 描述', () => {
    const def = RpcSchema.unary({
      desc: 'x',
      input: { name: z.string().describe('zod 的').cliArg({ desc: 'cli 的' }) },
      output: z.object({ ok: z.boolean() }),
    });
    const h = generateHelp(def, 'test cmd');
    expect(h).toContain('cli 的');
    expect(h).not.toContain('zod 的');
  });
});
