// recovery-page-html.ts —— 启动失败恢复页（u59，静态 HTML，主进程 data URL 加载）。
//
// 页面只经 preload 的 window.diyRecovery（info / action / onLog）跟主进程说话；
// 动作：重试启动 / 结束占用进程 / 换端口重试 / 打开数据根 / 打开日志 / 复制诊断 / 退出。
// 样式与语义照 design 分档：浅/深跟随系统、卡片 + 主按钮（重试启动唯一实心）。

export function recoveryPageHtml(): string {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>diy · 启动恢复</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #ffffff;
    --fg: #0a0a0a;
    --muted: #6b7280;
    --border: #e5e7eb;
    --card: #fafafa;
    --primary: #18181b;
    --primary-fg: #ffffff;
    --danger: #b91c1c;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #09090b;
      --fg: #fafafa;
      --muted: #a1a1aa;
      --border: #27272a;
      --card: #18181b;
      --primary: #fafafa;
      --primary-fg: #18181b;
      --danger: #f87171;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    font-size: 14px;
    line-height: 1.6;
    color: var(--fg);
    background: var(--bg);
    -webkit-user-select: none;
    user-select: none;
  }
  main { padding: 28px 32px; max-width: 760px; margin: 0 auto; }
  h1 { font-size: 18px; margin: 0 0 6px; font-weight: 600; }
  .sub { color: var(--muted); margin: 0 0 18px; }
  .card {
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--card);
    padding: 14px 16px;
    margin-bottom: 16px;
  }
  .label { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
  .message {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    white-space: pre-wrap;
    word-break: break-word;
    -webkit-user-select: text;
    user-select: text;
    margin: 0;
    color: var(--danger);
  }
  .path {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    word-break: break-all;
    -webkit-user-select: text;
    user-select: text;
  }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
  button {
    font: inherit;
    border-radius: 8px;
    padding: 7px 14px;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--fg);
    cursor: pointer;
  }
  button:hover { border-color: var(--fg); }
  button.primary {
    background: var(--primary);
    color: var(--primary-fg);
    border-color: var(--primary);
  }
  button:disabled { opacity: .5; cursor: default; }
  .result {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--muted);
    -webkit-user-select: text;
    user-select: text;
    min-height: 20px;
  }
</style>
</head>
<body>
<main>
  <h1>diy 启动没成功</h1>
  <p class="sub">不用手动找进程/文件夹 —— 下面的按钮可以直接处理；修好后点「重试启动」。</p>

  <div class="card">
    <div class="label">失败原因</div>
    <pre class="message" id="message">读取中…</pre>
  </div>

  <div class="card">
    <div class="label">数据根</div>
    <div class="path" id="home"></div>
    <div class="label" style="margin-top:8px">日志目录</div>
    <div class="path" id="logDir"></div>
  </div>

  <div class="actions">
    <button class="primary" id="btn-retry" data-action="retry">重试启动</button>
    <button data-action="kill">结束占用进程</button>
    <button data-action="port">换端口重试</button>
    <button data-action="open-home">打开数据根</button>
    <button data-action="open-log">打开日志</button>
    <button data-action="copy">复制诊断</button>
    <button data-action="quit">退出</button>
  </div>

  <div class="card">
    <div class="label">操作结果</div>
    <div class="result" id="result"></div>
  </div>
</main>
<script>
  const api = window.diyRecovery;
  const resultEl = document.getElementById('result');
  const buttons = Array.from(document.querySelectorAll('button[data-action]'));
  function setBusy(busy) {
    for (const button of buttons) button.disabled = busy;
  }
  if (api === undefined) {
    document.getElementById('message').textContent = 'preload 没加载（window.diyRecovery 不可用）';
  } else {
    api.info().then(function (info) {
      document.getElementById('message').textContent = info.message;
      document.getElementById('home').textContent = info.home;
      document.getElementById('logDir').textContent = info.logDir;
      document.title = info.title;
    });
    for (const button of buttons) {
      button.addEventListener('click', function () {
        const action = button.dataset.action;
        if (action === 'retry' || action === 'quit' || action === 'port') {
          setBusy(true);
          api.action(action).then(function (out) {
            if (out && out.text) resultEl.textContent = out.text;
          });
          return;
        }
        setBusy(true);
        api.action(action).then(function (out) {
          setBusy(false);
          resultEl.textContent = out && out.text ? out.text : '完成';
        }).catch(function (error) {
          setBusy(false);
          resultEl.textContent = '失败：' + String(error);
        });
      });
    }
  }
</script>
</body>
</html>`;
}
