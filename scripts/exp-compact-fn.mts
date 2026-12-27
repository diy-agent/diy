// 实验：真实模型跑一遍「函数式压缩」（toolChoice 强制 submit_summary）
//
// 与 exp-tool-choice.mts 的区别：那个只验证 toolChoice 本身；这个走完整的
// createSummaryCompactor（prompt 组装 / 强制工具 / 校验 / 重试 / degraded）。
//
// 跑法：DIY_HOME=~/.diy npx tsx scripts/exp-compact-fn.mts [modelKey]

import { createSummaryCompactor, type TranscriptEntry } from '../pkgs.ts/agent/entity-runtime/src/compaction.ts';

const modelKey = process.argv[2] ?? 'chen56@opencode-go/deepseek-v4.1-flash';

const entries: TranscriptEntry[] = [
    { message: { role: 'user', content: '我们定了两层账本：目标（顶层）→ WorkItem，步骤层退役。' }, origin: 'public', turn: 1 },
    { message: { role: 'assistant', content: '好的，PR #626 已开，分支 feat/drop-step。' }, origin: 'self', turn: 1 },
    { message: { role: 'tool', content: '测试通过：entity-runtime 517、entity-chat 194。' }, origin: 'self', turn: 2 },
    { message: { role: 'user', content: '那 #625 要不要先合？' }, origin: 'public', turn: 3 },
    { message: { role: 'assistant', content: '建议等 #626 一起，冲突只在列表那块。' }, origin: 'self', turn: 3 },
    { message: { role: 'user', content: '我在 29-artifacts 上建立了 feat/artifacts 分支，别当成别人的。' }, origin: 'public', turn: 4 },
    { message: { role: 'assistant', content: '记下了：worktree 29-artifacts / 分支 feat/artifacts 是我建的。' }, origin: 'self', turn: 4 },
    { message: { role: 'user', content: '继续。' }, origin: 'public', turn: 5 },
];

const compactor = createSummaryCompactor({ modelKey: () => modelKey, sessionId: 'exp-compact-fn' });
const started = Date.now();
const result = await compactor.compact({ entries, budget: { keepTurns: 1 }, turn: 6, turnId: 'turn-6', force: true });

console.log('model      :', modelKey);
console.log('durationMs :', Date.now() - started);
console.log('dropped    :', result?.dropped);
console.log('summarized :', result?.summarized);
console.log('errorStage :', result?.errorStage ?? '(无)');
console.log('summaryError:', result?.summaryError ?? '(无)');
console.log('--- summary ---');
console.log(result?.summary ?? '(无)');
