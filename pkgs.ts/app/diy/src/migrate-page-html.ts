// pkgs.ts/app/diy/src/migrate-page-html.ts —— 数据根迁移页（静态 HTML，主进程 data URL 加载）。
//
// 页面只经 preload 的 window.diyMigrate（plan / run / relaunch / quit / onProgress）跟主进程说话；
// 不在 main 里拼字符串插路径（路径由 plan 给，页面用 textContent 填，避免转义问题）。
// 样式照 design 语义走：浅/深色跟随系统、无任意值、卡片 + 主按钮。

export function migratePageHtml(): string {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>diy · 数据根迁移</title>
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
    --ok: #15803d;
    --warn: #b45309;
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
      --ok: #4ade80;
      --warn: #fbbf24;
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
  main { padding: 28px 32px; }
  h1 { font-size: 20px; margin: 0 0 6px; font-weight: 600; }
  .sub { color: var(--muted); margin: 0 0 20px; }
  .card {
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--card);
    padding: 14px 16px;
    margin-bottom: 16px;
  }
  .warn { border-color: var(--warn); }
  .warn h2 { color: var(--warn); }
  h2 { font-size: 14px; margin: 0 0 8px; font-weight: 600; }
  ol { list-style: none; margin: 0; padding: 0; }
  li.step { display: flex; gap: 10px; padding: 9px 0; border-bottom: 1px solid var(--border); }
  li.step:last-child { border-bottom: 0; }
  .icon {
    flex: 0 0 20px; height: 20px; line-height: 20px; text-align: center;
    border-radius: 999px; font-size: 12px; font-weight: 700;
    border: 1px solid var(--border); color: var(--muted);
  }
  li.step.running .icon { border-color: var(--fg); color: var(--fg); }
  li.step.done .icon { border-color: var(--ok); color: var(--ok); }
  li.step.error .icon { border-color: var(--danger); color: var(--danger); }
  li.step.skip .icon { opacity: .5; }
  .step-title { font-weight: 500; }
  .step-detail { color: var(--muted); font-size: 12px; word-break: break-all; -webkit-user-select: text; user-select: text; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .actions { display: flex; gap: 10px; align-items: center; margin-top: 18px; }
  button {
    font: inherit; border-radius: 8px; padding: 8px 16px; cursor: pointer;
    border: 1px solid var(--border); background: var(--bg); color: var(--fg);
  }
  button.primary { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
  button:disabled { opacity: .5; cursor: default; }
  .status { margin-left: auto; color: var(--muted); font-size: 12px; }
  .status.err { color: var(--danger); }
  .status.ok { color: var(--ok); }
  .hidden { display: none !important; }
  .note { color: var(--muted); font-size: 12px; margin: 8px 0 0; }
</style>
</head>
<body>
<main>
  <h1 id="title">数据根迁移</h1>
  <p class="sub" id="subtitle">正在检查数据根…</p>

  <div id="conflict" class="card warn hidden">
    <h2>发现两份 diy 数据</h2>
    <p style="margin:0 0 8px">旧数据根和新数据根都有现行库 <span class="mono">diy.db</span>，两份都像真数据，需要你选一份保留：</p>
    <p class="note" id="conflictPaths"></p>
  </div>

  <div class="card">
    <h2>迁移要做的步骤</h2>
    <ol id="steps"></ol>
  </div>

  <div id="actions" class="actions">
    <button id="btnRun" class="primary">开始迁移</button>
    <button id="btnUseTarget" class="primary hidden">用现有 ~/.diy 数据</button>
    <button id="btnQuit">退出</button>
    <span id="status" class="status"></span>
  </div>
</main>
<script>
(function () {
  const $ = (id) => document.getElementById(id);
  const api = window.diyMigrate;
  const elSteps = $('steps');
  const elStatus = $('status');
  const btnRun = $('btnRun');
  const btnUseTarget = $('btnUseTarget');
  const btnQuit = $('btnQuit');
  let plan = null;

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function setStatus(text, cls) {
    elStatus.textContent = text || '';
    elStatus.className = 'status' + (cls ? ' ' + cls : '');
  }

  function setStep(id, state, detail) {
    const li = elSteps.querySelector('[data-step="' + id + '"]');
    if (!li) return;
    li.className = 'step' + (state ? ' ' + state : '');
    const icon = li.querySelector('.icon');
    if (icon) icon.textContent = state === 'done' ? '✓' : state === 'error' ? '!' : state === 'skip' ? '–' : '·';
    if (detail !== undefined) {
      const d = li.querySelector('.step-detail');
      if (d) d.textContent = detail;
    }
  }

  function buildSteps() {
    elSteps.innerHTML = '';
    const p = plan;
    const stopDetail = p.livePids && p.livePids.length > 0
      ? '会先停掉还在跑的旧实例（pid ' + p.livePids.join(', ') + '）'
      : '没有在跑的旧实例，跳过';
    const backupDetail = p.backup
      ? '把旧的 ' + p.target + ' 整个改名到 ' + p.backup + '（只改名，不拷贝、不占额外空间）'
      : '旧的 ' + p.target + ' 不存在，无需备份';
    let moveDetail;
    if (p.kind === 'cleanup') {
      moveDetail = p.legacy + ' 没有数据要搬；' + p.target + ' 保持空目录';
    } else if (p.kind === 'conflict') {
      moveDetail = p.legacy + ' → ' + p.target + '（diy2.db → diy.db）';
    } else {
      moveDetail = '把 ' + p.legacy + ' 搬进 ' + p.target + '（diy2.db → diy.db）';
    }
    const rows = [
      ['stop', '停止旧的 diy 实例', stopDetail],
      ['backup', '备份旧数据（改名）', backupDetail],
      ['move', '把 diy2 数据搬回 diy', moveDetail],
      ['done', '重新打开 diy', '迁移完成后自动重启应用'],
    ];
    for (const row of rows) {
      const li = el('li', 'step');
      li.dataset.step = row[0];
      li.appendChild(el('span', 'icon', '·'));
      const body = el('div');
      body.appendChild(el('div', 'step-title', row[1]));
      body.appendChild(el('div', 'step-detail', row[2]));
      li.appendChild(body);
      elSteps.appendChild(li);
    }
  }

  async function init() {
    if (!api) {
      document.getElementById('subtitle').textContent = '宿主接口不可用（不是 Electron 迁移窗口）';
      btnRun.disabled = true;
      return;
    }
    plan = await api.plan();
    buildSteps();
    if (plan.kind === 'conflict') {
      $('title').textContent = '数据根迁移 · 需要选择';
      $('subtitle').textContent = '旧数据根和新数据根都有现行库 diy.db —— 选一份要保留的数据，另一份会改名备份（不删除、不拷贝）。';
      $('conflict').classList.remove('hidden');
      $('conflictPaths').textContent = '旧：' + plan.legacy + '　新：' + plan.target;
      btnRun.textContent = '用旧数据迁移（备份现有 ~/.diy）';
      btnUseTarget.classList.remove('hidden');
      setStep('backup', '', '把旧的 ' + plan.target + ' 整个改名备份到同级目录（不拷贝）');
    } else {
      $('subtitle').textContent = '把旧数据根 ' + plan.legacy + ' 搬回 ' + plan.target + '；旧数据只做改名备份，不拷贝。';
    }
    if (plan.livePids && plan.livePids.length > 0) {
      setStatus('等待确认（迁移会先停掉旧实例）');
    }
  }

  function finish(result) {
    if (result && result.ok) {
      setStatus('迁移完成，正在重新打开 diy…', 'ok');
      setStep('done', 'done');
      btnRun.disabled = true;
      btnUseTarget.disabled = true;
      btnQuit.disabled = true;
      setTimeout(function () { api.relaunch(); }, 700);
    } else {
      const msg = (result && result.error) || '迁移失败';
      setStatus(msg, 'err');
      btnRun.disabled = false;
      btnUseTarget.disabled = false;
      btnQuit.disabled = false;
    }
  }

  async function start(choice) {
    if (!api) return;
    btnRun.disabled = true;
    btnUseTarget.disabled = true;
    btnQuit.disabled = true;
    setStatus('正在迁移…');
    for (const id of ['stop', 'backup', 'move', 'done']) setStep(id, '');
    try {
      const result = await api.run(choice);
      finish(result);
    } catch (error) {
      finish({ ok: false, error: error && error.message ? error.message : String(error) });
    }
  }

  if (api) {
    api.onProgress(function (p) {
      if (!p) return;
      if (p.step === 'stop') {
        setStep('stop', p.state);
      } else if (p.step === 'backup') {
        setStep('backup', p.state, p.detail || undefined);
      } else if (p.step === 'move') {
        setStep('move', p.state, p.detail || undefined);
      } else if (p.step === 'done') {
        setStep('done', p.state);
      }
    });
  }

  btnRun.addEventListener('click', function () { start('legacy'); });
  btnUseTarget.addEventListener('click', function () { start('target'); });
  btnQuit.addEventListener('click', function () { if (api) api.quit(); else window.close(); });

  init().catch(function (error) {
    $('subtitle').textContent = '读迁移计划失败：' + (error && error.message ? error.message : String(error));
    btnRun.disabled = true;
  });
})();
</script>
</body>
</html>`;
}
