// chat-recipes.ts —— 「动词 → 入口」配方（help.recipes）。
//
// 为什么要有（2026-12-16 实验）：新 bot 拿到「建一个任务」裸需求花了 23 次工具调用才摸到
// `api.tasks.create`（先读 skill → 试已死的 diy CLI → ls/read → 才想到 apiHelp()）；
// 消息里带一行配方 → 4 次；skill desc 带触发条件 → 2 次。
// help 段原来只讲「字段是什么意思」，没有一行讲「要干 X 用 Y」—— 这一节补上。
//
// 写法规矩：一行 = 一个动词 + 一个可直接抄的入口（代码原样）；**只放高频动词**（≤1.5k 字符），
// 冷门靠 apiHelp() 按需查（apiHelp 全文 6018 字符 / 82 方法，不进常驻）。
// 每条都是 diy2 宿主此时真有的 API / 工具 —— 改 API 时同步改这里（单测钉了名字）。

export const CHAT_RECIPES: readonly string[] = [
    '不知道用什么 → run_code 里 apiHelp()（全量）/ apiHelp("chat")（单域）/ apiHelp("chat.wait")（单方法）',
    '建任务 → api.tasks.create({ projectId: "proj:diy", title, body })；叫醒它 → api.chat.chat({ id, text })',
    '给别的任务 / agent 发消息 → api.chat.chat({ id, text })；看它说了什么 → api.chat.history({ id, limit })',
    '等对方的新条目 → api.chat.wait({ id, sinceSeq, timeoutMs })；在不在跑 → api.chat.list({}) 的 running',
    '中止某轮 → api.chat.cancel({ id, botId? })',
    '要用某个技能 → skill({ name })（名字在 vars.skills）；技能的完整 desc → api.skills.list({ chatId })',
    '看这个实例是谁 → api.info()；看任务日志 → api.journal.list({ id })',
    '看这一轮实际发了什么 → api.traces.turns({ chatId, limit })',
    '后台作业 → api.jobs.list({}) / api.jobs.tail({ id })；停它 → api.jobs.kill({ id })',
    '压缩配置 → api.compact.get({}) / api.compact.save({ triggerTokens })',
    '改 diy 代码 → 先开 worktree（~/git/diy/diy.worktrees/<标识>），再 ./sha.sh check / test',
];
