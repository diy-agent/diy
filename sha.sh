#!/usr/bin/env bash

# Command appears to be unreachable. Check usage (or ignore if invoked indirectly).
# shellcheck disable=SC2329 # This function is never invoked. Check usage (or ignored if invoked indirectly).shellcheckSC2329
# shellcheck disable=SC2317
# shellcheck disable=SC2034 #secondary appears unused. Verify use (or export if used externally).shellcheckSC2034
set -o errtrace  # -E trap inherited in sub script
set -o errexit   # -e
set -o functrace # -T If set, any trap on DEBUG and RETURN are inherited by shell functions
set -o pipefail  # default pipeline status==last command status, If set, status=any command fail

## 开启globstar模式，允许使用**匹配所有子目录,bash4特性，默认是关闭的
shopt -s globstar
## 开启后可用排除语法：_workspaces=(~ ~/git/!(ignored)/ ~/git/other/*/ )
#
# 只收**真正的 workspace**（有 package.json **且有 sha.sh**）：目录残留不该把整套命令拖死。
# 实测 ##501 把 diy-dev 迁出主仓后，本地留下的 pkgs.ts/diy-dev/ 只剩 node_modules，
# glob 仍会命中 → `./sha.sh sync` 报 "No such file or directory" → build 直接 exit 127。
# ##512 另有一类：旧布局的包目录留下产物目录（含 npm-publish 生成的 package.json，
# 2026-11-15 前是 lib/，之后是 dist/）—— 既会被当成 workspace 跑 sha.sh（不存在 → exit 127），
# 又会被 npm 当成重复 workspace（报 EDUPLICATEWORKSPACE）。sha.sh 是 workspace 目录的标志。
_pick_workspaces() {
  local w
  # ##512 起 pkgs.ts 分层（pkgs.ts/<组>/<包>）；2026-12-14 #73：最后那个一层例外（flow_backup）已移进 archive/
  for w in pkgs.ts/*/ pkgs.ts/*/*/ apps/*/; do
    [[ -f "$w/package.json" && -f "$w/sha.sh" ]] && echo "$w"
  done
}
shopt -s extglob

# Get the real path of the script directory
# 用 dirname 直接取脚本所在目录：`command -v "${BASH_SOURCE[0]}"` 在 `bash sha.sh` 形态下
# （BASH_SOURCE[0] 不带斜杠、脚本又不在 PATH）返回空 → realpath "" 报错 → set -e 立刻退 1。
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

cd "$ROOT_DIR"
source sha.common.sh

# _workspaces=(pkgs/*/)
readarray -t _workspaces < <(_pick_workspaces)
_vendors=(vendor/*/)

####################################################################################
# app script
# 应用项目补充的公共脚本，不在bake维护范围
# 此位置以上的全都是bake工具脚本，copy走可以直接用，之下的为项目特定cmd，自己弄
####################################################################################

_ws_run() {
  for ws in "${_workspaces[@]}"; do
    (
      cd "$ws"
      echo "${inverse_surface}info: workspace: Running '$@' in '$ws'${reset}"
      run "$@"
    )
  done
}

# 各包的 `./sha.sh sync`：**只跑真有实现的包**。
#
# 为什么：49 个包里 48 个的 sync() 是空实现（`sync() { :; }`，模板自带的占位），
# 逐个起一个 bash + sha 引擎只为跑一个 `:` —— 实测 49 个子进程合计 2.67s，几乎全是启动开销。
# 静态看一眼包级 sha.sh 就能筛掉；有实现的（如 pkgs.ts/ui/core）照旧跑。
# 判据写成「精确匹配空实现」而不是「猜有没有逻辑」：匹配不上就走子进程，宁可多跑不漏跑。
_ws_run_sync() {
  local ws
  for ws in "${_workspaces[@]}"; do
    [[ -f "$ws/sha.sh" ]] || continue
    if grep -qE '^[[:space:]]*sync\(\)[[:space:]]*\{[[:space:]]*:[[:space:]]*;?[[:space:]]*\}' "$ws/sha.sh"; then
      continue
    fi
    (
      cd "$ws"
      echo "${inverse_surface}info: workspace: Running './sha.sh sync' in '$ws'${reset}"
      run command ./sha.sh sync
    )
  done
}

# mono所有workspaced项目上执行一条命令
exec()  {  _ws_run command "$@"; }
# build() {  _ws_run command ./sha.sh build; }
# mono所有workspaced的clean,包括删除build/dist等
#（各包 build/ 产物由自家 ./sha.sh clean 负责，见 pkgs.ts/*/sha.sh）
sha.def "clean" \
  --desc "清空 build / dist / .venv / node_modules（含各 workspace 的）"

clean() {
    run rm -rf ./build
    run rm -rf ./dist
    run rm -rf .venv
    run rm -rf .nodemodules
    _ws_run command ./sha.sh clean;
}

# mono所有workspaced的sync,包括uv sync、ln软链接到全局执行文件等
sync-deps() {
    # 装依赖用 **bun install**（2026-11-28 换掉 npm，##44 实测本机：清空 node_modules 重装
    # 4.5s vs npm 45s、幂等 0.34s vs 5.9s；bun 的 hoisted 布局与 npm 一致，所以
    # check-sync.mjs 那套「读 package-lock 的 link 条目」的判据原样可用）。
    # 附带好处：bun 按 package.json 的 workspaces 装、**根依赖一起装** —— npm 那边必须加
    # `--include-workspace-root`，漏了就漏装 remark-gfm / playwright-core（##255，干净
    # worktree 上 100% 复现），这个坑在 bun 下不存在。
    # 没装 bun 的机器回落 npm：功能等价，只是慢（多机 / CI 未铺 bun 时的逃生口）。
    if command -v bun >/dev/null 2>&1; then
        run bun install
    else
        echo "${warning}bun 未安装 → 回落 npm i --workspaces --include-workspace-root（慢但等价）${reset}" >&2
        run npm i --workspaces --include-workspace-root
    fi
    # 装依赖只补缺失、**不清改名残留**（实测 npm 会留着旧的 `node_modules/@diy-agent/rpc`，bun 同理
    # 不保证清）—— 残留会让包级构建护栏继续报「未同步」，故精准清一道（只删 lock 不认可的 workspace 软链接）
    run node scripts/check-sync.mjs --fix
    # vendor/sha 是 git subtree：内容随 checkout 下来，这里不再需要任何 submodule init。

    _ws_run_sync;

    # electron 二进制：全机一份 store + 本 worktree 只留软链（细节见 scripts/ensure-electron.mjs
    # 头注）。这里**不联网**（--no-download）：构建/检查用不到二进制，缺就一行提示；
    # 真起 Electron 的入口会硬校验（2026-12-14 #73：diy-app 删除后仓内已无此类入口）。
    run node scripts/ensure-electron.mjs --no-download --soft --quiet

    # 生成物冲突免手解：注册 merge=ours（见 scripts/ensure-merge-driver.mjs；本地仓库配置，幂等）
    run node scripts/ensure-merge-driver.mjs

    # 记下本次同步覆盖的 lock/manifest 指纹：build/check/test/lab 入口的
    # ensure-sync 拿 scripts/check-sync.mjs 比对它，判「有没有落后」
    run node scripts/check-sync.mjs --write-stamp
}

# mono所有workspaced的sync（= 依赖 + 测试数据根：建出 run/<app>/lab 并填真配置）
#
# ##452：**幂等短路**。原先每调一次就是依赖安装 + 子模块 + electron 检查 +
# 各包 sync + 真配置投影 ≈ 45s，而 agent 每轮验前都会 sync 一次 —— 其中 99% 的调用
# 什么都没变。现在先做一个毫秒级判断（`_sync_uptodate`）：
#   stamp 存在 且 比 lock（bun.lock / package-lock.json）/ 根与各包 package.json 都新 且 workspace 软链齐全
# ⇒ 直接返回（实测 ~30ms），不碰 node_modules 一下。
# 判据故意**只用 mtime 与 exists**（不重算哈希）：宁可误判「不新鲜」走全量，
# 也不许误判「新鲜」跳过真正的变更 —— 内容哈希那份权威判断在 check-sync.mjs 里，
# 全量路径仍会跑它；`--force` 强制无条件全量。
sha.def "gen-models" \
  --desc "拉取 models.dev 模型规格快照到包内 dist/（一天内自动跳过；新 worktree / 新机器靠它才有模型目录）"

# 包内快照 = 目录的离线兜底（2026-11-27）：没有它，模型面板一家服务商都没有。
# 快照不进 git，所以**每个新 worktree 都得由这一步生成**。sync 会自动调，
# 平时想手动刷新就 ./sha.sh gen-models [--force]。
gen-models()  {
    local target="pkgs.ts/model/models-dev-snapshot/dist/models.dev.json"
    local force=0
    case "${1:-}" in
        --force|-f) force=1 ;;
        "") ;;
        *) echo "${error}用法：./sha.sh gen-models [--force]${reset}" >&2; return 2 ;;
    esac
    if (( force == 0 )) && [[ -f "$target" ]]; then
        # bash 层先挡一道：gen 里也有 24h 判断，但那是起一个 node 进程
        #
        # 取 mtime **不用 `stat`**（2026-12-09，CI 换 Linux 时踩到）：原先写的是
        #   stat -f %m || stat -c %Y
        # 以为「macOS 用 -f、GNU 用 -c」。但 GNU 的 `stat -f` **不是失败**，它含义是
        # 「文件系统状态」（输出 ID/Namelen/Block Size…），退 0 —— 于是 `||` 的兜底永远不
        # 触发，mtime 拿到一坨多行文本，`$(( ))` 当场 `arithmetic syntax error`
        # （Linux CI 上 gen-models 必红）。macOS 上一直跑对，是因为 BSD 的 -f 才是 format。
        # 换成 node 一行：平台无关，且本函数下面本来就要 node（npm），不算新依赖。
        local mtime age
        mtime=$(node -e 'try{console.log(Math.floor(require("fs").statSync(process.argv[1]).mtimeMs/1000))}catch{console.log(0)}' "$target")
        # 拿到非数字就当 0（= 不新鲜，走重建）：宁愿多跑一次，也不让算术炸在 CI 里
        [[ "$mtime" =~ ^[0-9]+$ ]] || mtime=0
        age=$(( $(date +%s) - mtime ))
        if (( age < 86400 )); then
            echo "${info}模型规格快照在一天内 → 跳过（要重拉加 --force）${reset}"
            return 0
        fi
    fi
    [[ -d node_modules ]] || { echo "${error}还没装依赖：先跑 ./sha.sh sync${reset}" >&2; return 2; }
    if (( force == 1 )); then
        run env MODELS_DEV_FORCE=1 npm run gen -w @diy-agent/models-dev-snapshot
    else
        run npm run gen -w @diy-agent/models-dev-snapshot
    fi
}

sha.def "sync" \
  --desc "依赖同步：bun install + workspace 链接 + 测试数据根（run/<app>/lab）建与真配置填充"

sync()  {
    # 先校验参数（副作用之前）；错参数不能先写数据根再报错。
    local force=0
    case "${1:-}" in
        --force|-f) force=1 ;;
        "") ;;
        *) echo "${error}用法：./sha.sh sync [--force]${reset}" >&2; return 2 ;;
    esac

    # **先装依赖，再干活**：后面的 gen-models（`npm run gen`）与真配置投影
    # （`scripts/seed-test-llm.mjs` 要根依赖 js-yaml）都要求 node_modules 就位。
    # 新 worktree 一开始没有 node_modules，若先投影会在 bun install 之前就挂
    # （Cannot find module 'js-yaml'）。幂等时跳过安装，但后面两步仍跑（见下）。
    if ((force == 1)) || ! _sync_uptodate; then
        sync-deps
    else
        echo "${info}依赖未变（stamp 命中、workspace 链接齐全）→ 跳过依赖安装${reset}"
    fi
    # 装完依赖再补快照（fresh worktree 的 dist 是空的；bun 也会跑 workspace 的 prepare，但不能靠）。
    # 幂等短路也过一遍：一天内的快照直接跳过，超过 24h 要能在普通 sync 里自动重拉。
    gen-models
    # 真配置**填充**进 run/<app>/<label>（幂等；与依赖的幂等短路无关，每次都跑）。
    # `--defaults`：每个 app 的默认开发数据根 `run/<app>/lab` 也在这一步**建出来** —— 新 worktree
    # 里跑一次 sync 就能直接 `./sha.sh lab`，不必先起一次空实例再补配置。
    # 拷而不是直读：测试实例必须完整依赖自己的数据根（理由见 scripts/seed-run-home.sh 头注）。
    if [[ "${DIY_SYNC_HOME:-1}" != "0" ]]; then
        run bash scripts/seed-run-home.sh --defaults
    fi
}

# sync 的幂等快判：**只读、不写任何东西**，ms 级（sync 自己不能挂 ensure-sync，故这里自判）
_sync_uptodate() {
    local stamp="node_modules/.diy-sync.stamp"
    [[ -f "$stamp" ]] || return 1
    # 模型规格快照（包内兜底，不进 git）：没有它 sync 就不算新鲜 —— 否则 stamp 命中后
    # 永远补不上，新 worktree 的模型面板会一直空着
    [[ -f "pkgs.ts/model/models-dev-snapshot/dist/models.dev.json" ]] || return 1
    local f ws
    # 锁文件：bun.lock 是主用的，package-lock.json 留着给 npm 兜底，两个都看（有就比）
    for f in package.json package-lock.json bun.lock; do
        [[ -e "$f" ]] || continue
        # stamp 必须比每个 manifest 都新（`-nt` = 严格更新；同秒也判「不新鲜」，保守）
        [[ "$stamp" -nt "$f" ]] || return 1
    done
    for ws in "${_workspaces[@]}"; do
        [[ "$stamp" -nt "$ws/package.json" ]] || return 1
    done
    # workspace 软链齐全（包改名 / node_modules 被部分清掉时这里会漏，交给全量）
    # 名字用 sed 直接抠（不起 node：13 个包 × node 启动 ~60ms 就吃掉了整个预算）
    local name
    for ws in "${_workspaces[@]}"; do
        name=$(sed -n 's/^[[:space:]]*"name":[[:space:]]*"\([^"]*\)".*/\1/p' "$ws/package.json" | head -1)
        [[ -n "$name" ]] || return 1
        [[ -e "node_modules/$name" ]] || return 1
    done
    # 曾经这里还查「子模块已 init」：vendor/sha 2026-11-28 改成 git subtree（##44）后
    # 内容随 checkout 下来，没有子模块要 init，这段已删。
    return 0
}

# ── 同步闸门：入口前置「没 sync 就先 sync」（公开命令；实现见 sha.common.sh::ensure_sync）──
# 只挂 build/check/test/lab 入口；**sync 自身不挂**（否则递归）。
# 判据 / 处置策略**不在这里写** —— 包级 sha.sh（apps/diy）也用同一份实现，
# 否则「包级入口能不能自动补」又会两边各说一套（##536）。
ensure-sync() { ensure_sync; }

# 只看同步状态（只读、不改任何东西，含 electron 等只提示项）；落后时非零退出
sync-status() {  node scripts/check-sync.mjs "$@"; }

# 全局 bin 目录：Windows 的 `npm prefix -g` 本身就是 bin 目录（%APPDATA%\npm）；
# POSIX 下 bin 在 prefix/bin。
_link_global_bin() {
  local prefix
  prefix="$(npm prefix -g)"
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) printf '%s\n' "$prefix" ;;
    *) printf '%s\n' "$prefix/bin" ;;
  esac
}

# 本仓各 workspace 声明的 bin 名（`package.json.bin` 的对象键；字符串形态取包名末段）。
_ws_bin_names() {
  node -e '
    const fs = require("fs"), path = require("path");
    const out = [];
    // ##512 起 pkgs.ts 分层（pkgs.ts/<组>/<包>），故每个根都要“先看一眼自己、再看下一层”
    const walk = (dir) => {
      const p = path.join(dir, "package.json");
      if (fs.existsSync(p)) {
        const j = JSON.parse(fs.readFileSync(p, "utf8"));
        if (j.bin) {
          if (typeof j.bin === "string") out.push(String(j.name).split("/").pop());
          else out.push(...Object.keys(j.bin));
        }
      }
      for (const d of fs.readdirSync(dir)) {
        const sub = path.join(dir, d);
        if (d.startsWith(".") || !fs.statSync(sub).isDirectory()) continue;
        if (d === "node_modules" || d === "src" || d === "tests" || d === "test" || d === "build" || d === "lib") continue;
        walk(sub);
      }
    };
    for (const root of ["pkgs.ts", "apps"]) {
      if (!fs.existsSync(root)) continue;
      for (const d of fs.readdirSync(root)) {
        const sub = path.join(root, d);
        if (d.startsWith(".") || !fs.statSync(sub).isDirectory()) continue;
        walk(sub);
      }
    }
    console.log(out.join("\n"));
  '
}

# npm link 在 Windows 上**不覆盖**已存在的全局 shim（EEXIST: %APPDATA%\npm\<bin>）。
# 先删掉本仓会生成的那几个入口（<bin> / <bin>.cmd / <bin>.ps1）再 link，保证可重复执行。
#
# link = **安装**（本机全局命令），不是「只建一层软链」：npm 安装的包自带完整 build/prod，
# 这里链接到源码树也必须先有同一份产物，否则 link 完的 `diy` 立刻就报「缺 CLI 产物」
# （2026-11-29 现场：根 clean 后 build 缺省只编 pkgs → 全局 diy 失效）。
# 所以先 `build prod`（增量，热态几秒），再链 —— 概念上「装完即可用」。
link() {
  local bindir name
  build prod
  bindir="$(_link_global_bin)"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    rm -f "$bindir/$name" "$bindir/$name.cmd" "$bindir/$name.ps1"
  done < <(_ws_bin_names)
  _ws_run command npm link
}
unlink() {    _ws_run command npm unlink -g ; }
# 全仓检查入口：按用途分组（2026-12-01 用户裁：粗三档 + 无参只打印组列表）
#（子包目录下单用见 pkgs.ts/*/sha.sh check —— 那是子包自己的命令，与这里无关）
#
#   ./sha.sh check all    全量：tsc + lint + 全部护栏（CI / 提交前 / 拿不准）—— 与旧 `check` 等价
#   ./sha.sh check std    规范类：docs/standards 表里全部机器可判的判据 + 索引自洽
#   ./sha.sh check fast   快速：tsc + lint + 廉价护栏（跳过迁移产物 e2e 与规范总表）
#   ./sha.sh check        不带组 = 打印这张表（**不兼容旧用法**：调用点一律写 check all）
#
# ##452：`--changed` 只跑**受影响的那部分**（判据在 scripts/changed-plan.mjs，头注有全部规则），只挂在 all 上：
#   ./sha.sh check all --changed            # 按 git 改动裁剪（基线缺省 origin/main → main → HEAD~1）
#   ./sha.sh check all --changed --base m   # 换基线
#
# 子命令用框架原生的 `check.<组>` 注册（同 vendor.exec）；`check` 本身只打用法。
sha.def "check" --desc "检查：按组跑（all / std / fast）；不带参数列出组"
sha.def "check.all" \
  --opt "--changed:bool:只跑受 git 改动影响的部分（判据在 scripts/changed-plan.mjs）" \
  --opt "--base:string:--changed 的基线引用（缺省依次取 origin/main → main → HEAD~1）" \
  --desc "全量：类型检查 + lint + 全部护栏（CI / 提交前；--changed 按改动裁剪）"
sha.def "check.std" --desc "规范类：docs/standards 表里全部机器可判的判据 + 索引自洽"
sha.def "check.fast" --desc "快速：类型检查 + lint + 廉价护栏（跳过迁移产物 e2e / 规范总表）"

_check_usage() {
  cat >&2 <<'EOF'
用法：./sha.sh check <组>
  all    全量：tsc + lint + 全部护栏（CI / 提交前；--changed 按改动裁剪）
  std    规范类：docs/standards 表里全部机器可判的判据 + 索引自洽
  fast   快速：tsc + lint + 廉价护栏（跳过迁移产物 e2e 与规范总表）

单组帮助：./sha.sh check all -h
EOF
}

check() {
  _check_usage
  return 2
}

# 存量 worktree 的「能不能删」（##u9）：**只判不删** —— 删由人点头，判据在 scripts/worktree-sweep.mjs
#
#   ./sha.sh worktrees        # 可删清单 + 删之前该看的依据
#   ./sha.sh worktrees -v     # 连「留着」的一起列（每条都带原因）
#   ./sha.sh worktrees --json # 机器读
sha.def "worktrees" --desc "存量 worktree 的可删清单（只判不删）"
worktrees() {
  run node scripts/worktree-sweep.mjs "$@"
}

check.all() {
  local changed base
  sha.parse "$@" || return $?
  if [[ "$changed" == "1" ]]; then
    if [[ -n "$base" ]]; then _check_changed --base "$base"; else _check_changed; fi
  else
    _check_full
  fi
}

# 规范类：直接复用规范总纲的调度（README 的表就是清单，加规范不用改这里）
check.std() {
  ensure_sync
  run node scripts/check-standards.mjs --run
}

check.fast() {
  ensure_sync
  _check_full_body fast
}

# 读 scripts/changed-plan.mjs 的 shell 片段（plan_* 变量）
_plan_load() {
  eval "$(node scripts/changed-plan.mjs --sh "$@")"
}

# 相对基线有没有任何改动：**只走 git 内建**（不启 node = 不白花 0.3s）。
# Review 第 2 轮 ② 要的就是这条：无改动直接跑全量，别先算一遍 plan。
_has_changes() {
  local base="${DIY_CHECK_BASE:-origin/main}"
  git rev-parse --verify --quiet "$base" >/dev/null || return 0  # 认不出基线 ⇒ 当作有改动（保守）
  local f
  for f in "$@"; do
    [[ "$f" == --base ]] && return 0   # 显式给了基线就别猜（交给 --class 统一定面）
  done
  git diff --quiet "$base"...HEAD -- . || return 0   # 已提交部分（三点 = merge-base 比）
  git diff --quiet -- . || return 0                  # 未暂存
  git diff --quiet --cached -- . || return 0         # 已暂存
  f=$(git ls-files --others --exclude-standard | head -1)
  [[ -n "$f" ]] && return 0                          # 未跟踪
  return 1
}

# 增量检查：先问「这轮跑多大面」（`--class`，只看路径、毫秒级），再按面跑
_check_changed() {
  ensure-sync
  if ! _has_changes "$@"; then
    echo "${info}相对基线没有任何改动 → 直接全量（判据：--changed ≤ 全量）${reset}"
    _check_full_body
    return $?
  fi
  # 第一步：只花几个 git 调用定面（不做包图 / 护栏计算）——
  # 干净 worktree 里 `check --changed` 曾因「先算 plan 再退回全量」比全量还慢 2s（##452 Review ①）
  local mode
  mode=$(node scripts/changed-plan.mjs --class "$@") || { echo "${error}changed-plan --class 失败${reset}" >&2; return 1; }
  # full / none 都直接走全量本体：
  #   full —— 碰了根级配置 / 脚本，或不含 pkgs.ts/**（无法按包收敛）
  #   none —— 没有任何改动（Review 第 2 轮 ②：无改动不白算，直接跑全量；它本身 ~10s，
  #           但比「按面裁剪 + 一堆空跑」更可信，且 `--changed ≤ 全量` 自然成立）
  # 注意：`_check_full_body` 而不是 `_check_full` —— ensure-sync 上面已经跑过（差 0.5~0.9s）
  if [[ "$mode" == full || "$mode" == none ]]; then
    if [[ "$mode" == full ]]; then
      echo "${warning}↑ 改动碰了根级配置 / 脚本，或根本不含 pkgs.ts/**（无法按包收敛）→ 直接全量${reset}"
    else
      echo "${info}相对基线没有任何改动 → 直接全量（--changed ≤ 全量）${reset}"
    fi
    # 编能力包：各包 exports 指 dist/*.js，类型解析要靠它（#365 前置）
    build-pkgs
    _check_full_body
    return $?
  fi
  # data：纯数据改动（knowledge/ · docs/ · *.md）连 tsc / oxlint 都不用跑（Review ②）
  # none：没有改动 —— 但仍要跑「扫文件系统」的护栏（产物护栏：误 emit 的 .js 常被 .gitignore
  # 吞掉，git 改动集里根本看不见它），故不在这里直接返回
  _plan_load "$@"
  local g skip
  echo "${secondary}改动面：${plan_summary}（面=${mode}）${reset}"
  for skip in "${plan_skip[@]:-}"; do
    [[ -n "$skip" ]] && echo "${secondary}  · 跳过 ${skip}${reset}"
  done

  local -a _check_main_cmds=()
  if [[ "$plan_mode" != data ]]; then
    # 编能力包：tsc 要靠 dist/*.js 的类型（#365 前置）。data 分支不跑 tsc ⇒ 不编
    build-pkgs
    # 类型检查：**全图**（不收窄）。理由实测（##452）：tsc -b 自己有增量（.tsbuildinfo
    # 命中就跳过该 project）—— 改一个包内文件后全图 1.9s、只跑受影响包 1.6~4.6s，没差；
    # 而自己维护「受影响包 + 反向闭包」漏一个依赖方就是漏报。故「只跑该跑的」交给 TS 自己。
    # tsc -b 独占先跑：它吃满 CPU，和护栏并行时冷态反而变慢（实测 19.5s → 21.8s）——
    # 其余主检查与护栏再进下一个并行池。
    run npx tsc -b tsconfig.all.json --noEmit
    # rpc 浏览器安全用的是非 composite 的独立 config（不写 buildinfo、每次全量 ~2s），
    # 而它只读 diy-rpc ⇒ 只在 diy-rpc 受影响时跑
    if ((plan_browser)); then
      _check_main_cmds+=("npx tsc --noEmit -p pkgs.ts/core/rpc/tsconfig.browser.json")
    fi
    # lint：逐文件判据，只需受影响包的目录
    if (( ${#plan_lint[@]} > 0 )); then
      local _lint_cmd
      printf -v _lint_cmd '%q ' npx oxlint "${plan_lint[@]}"
      _check_main_cmds+=("${_lint_cmd% }")
    fi
  fi
  # 护栏：只跑扫描根与改动集相交的（每条跳过都带 why，上面的 · 行）；
  # 和上面的主检查同池并行（`_check_guards` 从局部 `_check_main_cmds` 读它们）。
  local -a plan_guards=()
  local g
  for g in "${plan_guard_cmds[@]:-}"; do
    [[ -n "$g" ]] || continue
    plan_guards+=("$g")
  done
  if (( ${#_check_main_cmds[@]} + ${#plan_guards[@]} == 0 )); then return 0; fi
  _check_guards "${plan_guards[@]}" || return 1
}

# 全量检查（`check` 不带参数 = 这条：CI / 提交前 / 拿不准时用；判据**不得**为提速而缩小）
_check_full() {
  ensure-sync
  _check_full_body
}

# 全量检查的本体（不含 ensure-sync：给已经做过前置检查的调用方复用，避免重复付 0.5~0.9s）
# ── check 并行执行（主检查 + 护栏同池）──────────────────────────────────────────
#
# 主检查（tsc -b / oxlint / rpc 浏览器 tsc）与 17 条护栏**互相独立**（谁也不读谁的结果），
# 串行跑 = 纯相加。2026-12-20（u3）把它们放进同一个并行池：总时间 ≈ 最慢的那条（冷态是
# tsc -b，热态是护栏里最慢的 check-exec-bit / check-specs）。**判据一条没减、也没放宽**。
# 输出先落各自的临时文件：V（verbose 主检查）成功也回放（保留 run 命令行 + oxlint 的
# `Found … warnings` 摘要），G（护栏）成功不冒泡、失败才贴 `✗ 护栏失败：<cmd>` + 完整输出。
_check_parallel() {
  local -a entries=( "$@" )
  local tmp i=0 entry kind cmd idx r rc=0
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/diy-check.XXXXXX") || return 1
  local -a pids=() cmds=() kinds=()
  for entry in "${entries[@]}"; do
    i=$((i+1))
    kind="${entry:0:1}"
    cmd="${entry:2}"
    cmds+=("$cmd")
    kinds+=("$kind")
    if [[ "$kind" == V ]]; then
      ( eval "run $cmd" >"$tmp/$i.log" 2>&1; printf '%s' "$?" >"$tmp/$i.rc" ) &
    else
      ( eval "$cmd" >"$tmp/$i.log" 2>&1; printf '%s' "$?" >"$tmp/$i.rc" ) &
    fi
    pids+=("$!")
  done
  for idx in "${!pids[@]}"; do
    wait "${pids[$idx]}" 2>/dev/null
    r=$(cat "$tmp/$((idx+1)).rc" 2>/dev/null || echo 1)
    if [[ "$r" != "0" ]]; then
      rc=1
      if [[ "${kinds[$idx]}" == G ]]; then
        echo "${error}✗ 护栏失败：${cmds[$idx]}${reset}" >&2
        sed 's/^/    /' "$tmp/$((idx+1)).log" >&2
      else
        cat "$tmp/$((idx+1)).log" >&2
      fi
    elif [[ "${kinds[$idx]}" == V ]]; then
      cat "$tmp/$((idx+1)).log" >&2
    fi
  done
  rm -rf "$tmp"
  return "$rc"
}

# 跑护栏（调用方可用局部数组 `_check_main_cmds` 塞主检查，一起进并行池）
_check_guards() {
  local -a entries=() c
  if [[ "${_check_main_cmds+x}" == "x" ]]; then
    for c in "${_check_main_cmds[@]}"; do entries+=("V $c"); done
  fi
  for c in "$@"; do entries+=("G $c"); done
  _check_parallel "${entries[@]}"
}

# $1 = all | fast（fast 跳过两条慢护栏：迁移产物 e2e 与规范总表）
_check_full_body() {
  local mode="${1:-all}"
  # 类型检查独占先跑（吃满 CPU；与护栏并行时冷态会变慢：实测 19.5s → 21.8s）。
  run npx tsc -b tsconfig.all.json --noEmit
  # 剩下两条主检查互不依赖，和护栏一起进并行池（`_check_main_cmds` 是局部变量，`_check_guards` 动态作用域读它）
  local -a _check_main_cmds=(
    # 2026-12-14（#73）：diy-app 已删，lint 回到 pkgs.ts + apps 全量（不再有 ignore-pattern）。
    "npx oxlint pkgs.ts/ apps/"
    "npx tsc --noEmit -p pkgs.ts/core/rpc/tsconfig.browser.json"
  )
  # 产物护栏：TS 包源码目录旁不得出现编译产物（实现见 scripts/check-no-emit.sh）
  local -a guards=(
    "bash scripts/check-no-emit.sh"
  # dist 保鲜护栏（2026-11-26 事故）：运行时读 dist 的包，dist 不许比 src 旧 ——
  # 否则本地跑的是旧产物，而 check / dev 都看不出来（`@diy-agent/tools` 的 dist 停在 11-24，
  # 少了 await 让每次多步工具轮都被网关 400）。实现与判据见 scripts/check-dist-fresh.mjs
    "node scripts/check-dist-fresh.mjs"
  # 可执行位护栏：shell 脚本在 git 索引里必须 100755（Windows 提交会静默丢位，实现见 scripts/check-exec-bit.sh，详见 ##304(Windows 提交丢可执行位)）
    "bash scripts/check-exec-bit.sh"
  # 本机 git 状态（##534）：hooksPath 是否还有效（坏路径会让钩子**静默**全部失效）+ local main
  # vs origin/main 漂移。**只告警不失败** —— 实现见 scripts/check-git-state.sh
    "bash scripts/check-git-state.sh"
  # 原子写护栏：落盘目录（diy/server、facts）里整文件覆盖写必须走 writeFileAtomic（实现见 scripts/check-atomic-write.sh，详见 ##383(整文件覆盖写加固)）
    "bash scripts/check-atomic-write.sh"
  # vi.mock 禁令护栏（##402）：test-unit 跑 `--no-isolate`，vi.mock 改全局模块表会**静默失效**
  #（实现见 scripts/check-no-vi-mock.sh；替代写法 = 注入 / 手写假对象 / server.deps.inline alias）
    "bash scripts/check-no-vi-mock.sh"
  # 异常码护栏（##394）：新增 `throw new` 必须带 code（<域>/<kebab-case>）；存量按 LEGACY_THROW_BASELINE 比例递减
  #（实现见 scripts/check-error-code.sh，判据见 rule.err-triage；**别改成整文件豁免** —— 那会让新代码永远不被拦）
    "bash scripts/check-error-code.sh"
  # 文档状态机 + 数字出处护栏（2026-11-28）：状态行必须有（存量棘轮）、
  # 「唯一口径」这类权威话术只许出现在定稿、stats 块要与库一致、手抄库表数字不许新增。
  # 实现见 scripts/check-docs.mjs；状态写 `> 状态：草稿 | 候选 | 定稿`
    "node scripts/check-docs.mjs"
  # 知识库不陈旧护栏（#144 批 2）：INDEX 对齐 / 出处悬空 / 旧 diy CLI 命令词（非历史行）。
  # 实现见 scripts/check-kb.mjs；规范见 docs/standards/docs.md#kb-fresh
    "node scripts/check-kb.mjs"
  # 包可见性白名单：对外发布只有 @diy-agent/rpc 与 @diy-agent/ui（不许 private），其余必须 private；
  # 且对外包不许依赖 @diy-agent/* 内部包（否则使用时 registry 找不到）。实现见 scripts/check-pkg-visibility.mjs
    "node scripts/check-pkg-visibility.mjs"
  # 包依赖声明 ⊆ 实际 import（T2）：生产源码 import 到的包必须在 package.json 里声明 ——
  # 少声明一个本地 tsc 因 hoist 看不出来，干净环境里才炸。实现见 scripts/check-pkg-imports.mjs
    "node scripts/check-pkg-imports.mjs"
  # barrel 值闭包不含域包（T2）：`.` 入口的值 import 闭包命中域包即红（chat-tools 真事故：
  # barrel 把 entity-runtime / node:sqlite 拖进通用工具入口）。实现见 scripts/check-barrel-closure.mjs
    "node scripts/check-barrel-closure.mjs"
  # runtime 依赖闭包（##455 #5）随 Electron runtime/ 一起退役（2026-12-14 #73：diy-app 删除后无 runtime/ 可扫）
  # 跨 worktree 软链禁令（2026-12-11）：node_modules 里的软链只能指向本仓自己 ——
  # 指到别的 worktree 时，那边一删链接就悬空、tsc / vitest 静默读到另一份代码。
  # 实现见 scripts/check-sync.mjs --links-only（只判链接目标，不查 sync 印记）
    "node scripts/check-sync.mjs --links-only"
  # 迁移指纹表（Flyway 式 checksum）：改了迁移文件却没重新生成 → 运行时「文件被改过」就查不出来。
  # 生成：node scripts/gen-migration-checksums.mjs
    "node scripts/check-migration-checksums.mjs"
  # 迁移只能追加（2026-12-11）：编号必须 001..N 连续、index-list 顺序与编号一致。
  # 在中间插入 / 删旧文件 = 库的执行顺序与 schema_migrations 再也对不上。
    "node scripts/check-migration-order.mjs"
  # 迁移演练护栏（2026-12-21 事故）：改了迁移面（migration/src、entity-runtime db.ts）却没在 prod 副本上
  # 演练过 → 红（合成 fixture 长不出真实库形状，135 撞 UNIQUE(chat_id,url) 回滚）。
  # 过法：npx tsx scripts/verify-migration-prod.mts（成功写戳 node_modules/.cache/migration-rehearsal.json）
    "node scripts/check-migration-rehearsal.mjs"
  # 产物态迁移闸门 e2e 是**慢**护栏（起三次真服务），在数组末尾按 fast 档排除，见下方。
  # 同步 IO 护栏（##408 刀 16）：主进程 / shared / preload 里新增 `*Sync` 的磁盘或子进程调用一律 ✗
  #（实现见 scripts/check-sync-io.sh；用户口径「app 不允许有 sync 的 io 操作」；存量按
  # LEGACY_SYNC_IO_BASELINE 棘轮递减，逃生口 `// sync-io-ok: <理由>`）
    "bash scripts/check-sync-io.sh"
  # OS 边界护栏（2026-12-27 重启；批 7 u24）：平台/运行环境事实（process.platform / process.arch /
  # process.versions.electron / node:os 的 platform()/arch()/type()）只许出现在 pkgs.ts/core/os/；其余 pkgs.ts / apps 源码
  # 走 os.caps.* / os.* 能力 API。实现见 scripts/check-os-boundary.mjs，判据见
  # docs/standards/runtime-boundaries.md#os-boundary（逃生口 `// os-boundary-ok: <理由>`）
    "node scripts/check-os-boundary.mjs"
  # renderer 图里不许出现 node/electron（2026-11-04 黑屏事故：barrel 带出 node:child_process）；
  # 实现见 scripts/check-renderer-boundary.mjs。tsc/oxlint 都抓不到
  # 「经由哪个包拉进来的」，只有遍历 import 图才行。
    "node scripts/check-renderer-boundary.mjs"
  # UI 任意值护栏（##52）：组件代码里不许出现 `bg-[#888]` / `text-[13px]` / `rounded-[7px]` 这类任意值
  #（实现见 scripts/check-ui-tokens.mjs；判据见 docs/standards/ui-tokens.md#ui-tokens；
  # 存量按 scripts/ui-tokens-baseline.txt 棘轮递减，逃生口 `// ui-token-ok: <理由>`）
    "node scripts/check-ui-tokens.mjs"
  # 时间口径护栏（2026-12-21）：记录类时间一律本地时区 + 偏移（`toISOString()` 恒 UTC）；
  # 实现见 scripts/check-time-caliber.mjs，判据见 docs/standards/time.md#time-caliber
    "node scripts/check-time-caliber.mjs"
  # 默认参数治理护栏（Work #260 u2）：危险参数不得有默认（生产数据根缺省 / 敏感 schema 默认 /
  # 库内读 process.env / 新增 DEFAULT_* 常量）；存量按 scripts/default-params-baseline.txt 棘轮递减。
  # 实现见 scripts/check-default-params.mjs，判据见 docs/standards/default-params.md#default-params
    "node scripts/check-default-params.mjs"
  # 异步必须 await 护栏（2026-12-25）：Promise 值被同步取值 / as 断言抹掉 Promise / 浮空 Promise；
  # 实现见 scripts/check-async-await.mjs，判据见 docs/standards/runtime-boundaries.md#await-required
    "node scripts/check-async-await.mjs"
  )
  # 构建配置漂移护栏（2026-10-31）：各包 tsconfig.build.json 的 composite/references 与
  # tsconfig.build-all.json 都是**生成物**（node scripts/gen-tsconfig-build-all.mjs）——手改就报。
  # 文件**不存在**时先生成、不判漂移：它落在 build/ 里，而 clean / 全新 worktree 都没有 build/ ——
  # 2026-11-23 实测，干净 worktree 上 `./sha.sh clean && ./sha.sh check all` 必红，人第一反应是去
  # 重跑 gen（提示说的就是那句），跑了才发现「本来就没有，不是被人改坏」。
  if [[ -f build/tsconfig.build-all.json ]]; then
    guards+=("node scripts/gen-tsconfig-build-all.mjs --check")
  else
    echo "${secondary}build/tsconfig.build-all.json 不存在（clean 后 / 新 worktree）→ 先生成再比${reset}"
    run node scripts/gen-tsconfig-build-all.mjs
  fi
  # 规范索引自洽（##52）：docs/standards/README.md 的表、正文锚点、检查脚本三者互相对得上；
  # 反向也查 —— 护栏区里跑了但表里没写的脚本同样算错（加了护栏没人知道 = 白加）。
  # 实现见 scripts/check-standards.mjs（只查索引，不重跑任何判据）
  guards+=("node scripts/check-standards.mjs")
  if [[ "$mode" != "fast" ]]; then
    # 三条**慢**护栏（fast 档跳过）：迁移产物 e2e 起三次真服务（6~10s）；
    # 构建告警护栏跑三次 vite build（~9s）；规范总表要解析家目录那 5 份链文件（~2s，且跨机器会 skip）
    # 产物态迁移闸门 e2e（2026-11-27 事故：源码态全绿、产物态 spawn 不了 migrate-worker）：
    # 用 build/prod 起真服务，验「老库拦 / 迁完直进 / 真缺才拦」。产物没构建时自己跳过。
    guards+=("node scripts/check-migration-gate.mjs")
    # 构建告警护栏（2026-12-22 用户）：build prod 的 react-compiler / rolldown 告警（56 条、日志 1350 行）
    # 不让 vite 退出非零 ⇒ 不会有人发现；这里把「构建带告警 / 失败」变成红。实现见 scripts/check-build-warnings.mjs
    guards+=("node scripts/check-build-warnings.mjs")
    # 各领域规范索引护栏（##388）：~/SPECS.md 的 key 唯一 / 指针可解析 / 链上新增未收录
    #（ratchet：存量基线 scripts/specs-unindexed.txt；实现见 scripts/check-specs.mts）
    guards+=("npx tsx scripts/check-specs.mts")
  fi
  _check_guards "${guards[@]}" || return 1
}
sha.def "standards" \
  --desc "开发规范：按规范名跑核查（缺省 = 全跑）；索引与正文真源在 docs/standards/README.md

用法: ./sha.sh standards                          全跑
      ./sha.sh standards <key>                    只跑一条（如 ui-tokens）
      ./sha.sh standards <key> --list|--self-test 透传 flag 给该规范的核查脚本
      ./sha.sh standards --list                   只列规范表（不跑）
      ./sha.sh standards --self-test              索引护栏自己的判据自检"

# 规范体系（##52）：总纲 / 正文 / 核查脚本三件套。本命令从 README 的表读「规范 → 检查脚本」映射，
# 所以**加规范只需改文档 + 放脚本**，不必动这里。
# 路由：`--list` / `--self-test` / `--run` 开头的直接给 check-standards 自己；其余（<key> [flags…]）
# 加 `--run` 前缀 —— 否则 `standards --list` 会被 --run 当成全跑（2026-12-23 实测跑了 39s）。
standards() {
    case "${1-}" in
        --list|--self-test|--run) run node scripts/check-standards.mjs "$@" ;;
        *) run node scripts/check-standards.mjs --run "$@" ;;
    esac
}

# 全仓唯一自动修复入口：格式化 + lint 可修项，能修的全修
sha.def "doc-stats" \
  --desc "重写文档里的 stats 块（库表数字 + 表名 + 查询 + 时刻）；--list 看有哪些查询"

# 文档里的库表数字一律**生成**，不手写（2026-11-28 事故：确认稿把 41/46/34 三个来自不同表、
# 不同时刻的数字当事实，迁移按它排会漏 10 个房）。判据与用法见 scripts/doc-stats.mjs 头注。
doc-stats() {
    run node scripts/doc-stats.mjs "$@"
}

sha.def "tools-stats" \
  --desc "工具调用统计（只读）：频次 / 失败率 / 失败原因分类（--days N · --top N · --db path · --json）"

# 口径固定、可复跑只读统计（Work #327 u1）：用户「很多工具调用失败率很高，需要专门调研」。
tools-stats() {
    run node scripts/tools-stats.mjs "$@"
}

sha.def "migrate" --desc "迁移工具：checksums（重算指纹）/ verify（prod 副本演练）；不带参数打用法"
sha.def "migrate.checksums" --desc "重算迁移指纹表（改 / 加迁移后跑；不跑 check-migration-checksums 会红）"
sha.def "migrate.verify" --desc "拿生产库副本跑一遍完整迁移（缺省 ~/.diy；可透传 --home / --db / --keep）"

# 迁移的两条人肉入口（= scripts/gen-migration-checksums.mjs / scripts/verify-migration-prod.mts）：
# 人只记 `./sha.sh migrate checksums` / `./sha.sh migrate verify`，缺省参数即可跑。
migrate() {
  cat >&2 <<'EOF'
用法：./sha.sh migrate <子命令>
  checksums   重算迁移指纹表（改了 pkgs.ts/core/migration/src/NNN-*.ts 后跑）
  verify      拿生产库副本跑一遍完整迁移（缺省 ~/.diy；可加 --home / --db / --keep）
EOF
  return 2
}
migrate.checksums() {
    run node scripts/gen-migration-checksums.mjs "$@"
}
migrate.verify() {
    run npx tsx scripts/verify-migration-prod.mts "$@"
}

sha.def "fix" \
  --desc "格式化 + lint 自动修（oxfmt / oxlint --fix）"

fix() {
  # oxfmt 自己会读 .prettierignore
  run npx oxfmt --write pkgs.ts/ apps/
  run npx oxlint --fix pkgs.ts/ apps/
}
# 全部测试：各包 vitest
#
# ##452：`test related <改动文件…>` 只跑**导入链上受影响的测试**（静态 import 图反查）
#   ./sha.sh test related pkgs.ts/x/src/a.ts   # 给文件
#   ./sha.sh test related                      # 不给 = 用当前 git 改动集（判据同 check all --changed）
#   ./sha.sh test related --dry-run            # 只列选中哪些，不跑（排查「怎么没选我这条」）
# 判据在 scripts/related-tests.mjs（头注：为什么不用 vitest related —— 它要跑全套模块图，
# 实测（当时的 diy-app）上 92s ≈ 全量，等于没省）。
# 直接跑各 workspace 的 vitest（**不经** `<ws>/sha.sh`）——
#
# 为什么（2026-10-31 实测本机）：`_ws_run command ./sha.sh test-unit` 每个包都要起一个 bash 并
# `source` 整个 sha 引擎（vendor/sha 很大）：**~1.0s/包** × 24 个包 = 24s 纯启动，而 vitest 自己
# 启动只要 ~0.4s。语义不变：仍然**每包一个独立进程**（一个包红了不影响其余、也不会把别人拖崩），
# 只是去掉中间那一层脚本。
#
# 2026-12-14（#73）：diy-app 删除后不再有「包级专属测试目标」这一例外。
# 逐包结果汇总：**默认跑完再报**（2026-10-31）——
# 以前遇红即停（`set -e` 一刀切），实测把 **14 个从没跑过的包 + 22 条红**一起藏掉：
# 人只看到「第一个红的包」，会以为那就是全部。现在默认继续跑、末尾列失败清单，
# 有失败就非零退出；要旧行为传 `--fail-fast`。
_ws_report() {
    if [[ $# -eq 0 ]]; then
        echo "${info}✓ 所有 workspace 测试通过${reset}"
        return 0
    fi
    echo "${error}✗ ${#} 个 workspace 有失败（清单如下；--fail-fast 可改回遇红即停）：${reset}" >&2
    local ws
    for ws in "$@"; do echo "  ${error}·${reset} $ws" >&2; done
    return 1
}

# 每包内并行几个 worker（默认 min(4, CPU 核数)；`DIY_TEST_WORKERS=1` 回到全串行）
# 2026-12-20（批 139 u5）：包内改**有界并行**（隔离保持；包与包之间仍串行）。
#   · 没加 --no-isolate：entity-runtime 的 trace 全局态、diy 的集成用例会跨文件串台
#     （2026-12-20 实测 --no-isolate 分别红 29 条 / 14 条）。
#   · 2026-12-09 记的「并发跑偶发超时」是无界并发；有界 4 + 隔离实测（8 核 macOS）：
#     entity-runtime 346→146s、apps/diy 176→72s、entity-chat 197→40s；
#   · 时序敏感的固定 sleep 用例已改轮询（entity-runtime watch-cache.test.ts）。
_test_workers() {
    local n="${DIY_TEST_WORKERS:-}"
    if [[ "$n" =~ ^[0-9]+$ ]] && (( n >= 1 )); then
        echo "$n"
        return
    fi
    n=$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4)
    [[ "$n" =~ ^[0-9]+$ ]] || n=4
    (( n > 4 )) && n=4
    (( n < 1 )) && n=1
    echo "$n"
}

# $1 = fail_fast（1 = 遇到第一个红就收工）
_ws_vitest() {
    local fail_fast="${1:-0}" ws rc=0
    local failed=()
    local workers
    workers=$(_test_workers)
    for ws in "${_workspaces[@]}"; do
        [[ -f "$ws/vitest.config.ts" ]] || continue
        # 有 config 不等于有测试（diy-compact / diy-context / workbench-plugin …）：vitest 在
        # 「一个测试文件都没找到」时退出码 1，会让整串跑不动 —— 直接跳过（旧路径
        # `<ws>/sha.sh test-unit` 也是直接退 1，只是那时被包一层看着像“跑过了”）。
        [[ -d "$ws/tests" ]] || continue
        echo "${inverse_surface}info: workspace: test '$ws'${reset}"
        if run node_modules/.bin/vitest run --root "$ws" --maxWorkers="$workers"; then
            :
        else
            failed+=("$ws")
            if [[ "$fail_fast" == "1" ]]; then
                _ws_report "${failed[@]}" || rc=1
                return "$rc"
            fi
        fi
    done
    _ws_report "${failed[@]}" || return 1
    return 0
}

# 2026-12-01：拆成父子命令（用户裁：all / unit / pkg / related / e2e；无参只打印组列表）。
#   ./sha.sh test all        全仓：pkgs.ts + apps/diy 全部 vitest
#   ./sha.sh test unit       只跑单测（与 all 同口径；老的 `test-unit` 命令保留为别名）
#   ./sha.sh test pkg <名>   只跑匹配的 workspace（如 diy / entity-chat / rpc）
#   ./sha.sh test related .. 只跑导入链上受影响的测试（判据在 scripts/related-tests.mjs）
sha.def "test" --desc "跑测试：按组跑（all / unit / pkg / related）；不带参数列出组
**只认这里列出的组，不接 vitest 自己的参数**：本命令按包逐个起 vitest，
要传 --reporter / -t / --coverage 这类，直接跑 node_modules/.bin/vitest run --root <包>。
（直接跑 vitest 时也建议 --maxWorkers<=4（隔离保持）；别无界并发，见下。）"
sha.def "test.all" \
  --opt "--fail-fast:bool:第一个包失败就停（不再跑后面的）" \
  --desc "全仓：pkgs.ts + apps/diy 全部 vitest
**每包有界并行、包之间串行**：每包 --maxWorkers=min(4, CPU 核)（隔离保持），
包与包仍逐个跑。无界并发曾把真实 IO / 定时器时序挤成偶发超时（2026-12-09 实测）；
要回到全串行：DIY_TEST_WORKERS=1 ./sha.sh test unit。"
sha.def "test.unit" \
  --opt "--fail-fast:bool:第一个包失败就停（不再跑后面的）" \
  --desc "只跑单测（同 all 口径；test-unit 是它的别名）"
sha.def "test.pkg" \
  --arg "NAME:workspace 路径片段（如 diy / entity-chat / rpc）" \
  --desc "只跑匹配的 workspace 的 vitest（同样有界并行）
比 test all 快，用于盯一个包；口径与 all 一致，不会得出「单跑绿、all 红」的错觉。"
sha.def "test.related" \
  --opt "--dry-run:bool:只列选中哪些，不跑（排查「怎么没选我这条」）" \
  --arg "FILES...:改动过的文件（缺省 = 按 git 改动推）" \
  --desc "只跑导入链上受影响的测试（判据在 scripts/related-tests.mjs）"

_test_usage() {
  cat >&2 <<'EOF'
用法：./sha.sh test <组>
  all      全仓：pkgs.ts + apps/diy 全部 vitest
  unit     只跑单测（同 all 口径；test-unit 是它的别名）
  pkg <名> 只跑匹配的 workspace（如 diy / entity-chat / rpc）
  related  只跑导入链上受影响的测试（后面可跟文件；缺省按 git 改动推）

⚠️ 两条容易踩的：
  · 本命令**不接 vitest 自己的参数**（--reporter / -t / --coverage 都会被当成未知选项）。
    要传就直接跑：node_modules/.bin/vitest run --root <包> --maxWorkers=4
  · **每包有界并行**（默认 --maxWorkers=min(4, CPU 核)，隔离保持）：别开无界并发 / --no-isolate ——
    真实 IO 与定时器时序会被挤兑成偶发超时，全局模块态也会串台。要全串行：DIY_TEST_WORKERS=1。

单组帮助：./sha.sh test all -h
EOF
}

test() {
  _test_usage
  return 2
}

test.all() {
  local fail_fast
  sha.parse "$@" || return $?
  ensure-sync
  local ff=0; [[ "$fail_fast" == "1" ]] && ff=1
  _ws_vitest "$ff"
}

test.unit() { test.all "$@"; }

test.pkg() {
  local name="${1:-}"
  if [[ -z "$name" ]]; then
    _test_usage
    return 2
  fi
  ensure-sync
  local ws matched=0 rc=0
  for ws in "${_workspaces[@]}"; do
    [[ "$ws" == *"$name"* ]] || continue
    [[ -f "$ws/vitest.config.ts" && -d "$ws/tests" ]] || continue
    matched=1
    echo "${inverse_surface}info: workspace: test '$ws'${reset}"
    # 每包有界并行（默认 ≤4 个 worker、隔离保持）；见 `_test_workers` 与 `test.all` 的说明。
    run node_modules/.bin/vitest run --root "$ws" --maxWorkers="$(_test_workers)" || rc=1
  done
  if (( matched == 0 )); then
    echo "${error}没有匹配的 workspace：${name}（./sha.sh test 看用法）${reset}" >&2
    return 2
  fi
  return "$rc"
}

test.related() {
  local dry_run
  local -a FILES=()
  sha.parse "$@" || return $?
  local -a extra=()
  [[ "$dry_run" == "1" ]] && extra+=(--dry-run)
  _test_related "${extra[@]:-}" "${FILES[@]:-}"
}

_test_related() {
  ensure-sync
  local has_files=0
  local a
  for a in "$@"; do
    case "$a" in --*) ;; *) has_files=1 ;; esac
  done
  if ((has_files)); then
    run node scripts/related-tests.mjs --files "$@"
  else
    run node scripts/related-tests.mjs "$@"
  fi
}

# 编程中快速验证：各包单测，不构建、不起 Electron
# 默认**跑完再汇总**（`--fail-fast` 改回遇红即停）
test-unit() {
  local fail_fast=0
  local a
  for a in "$@"; do [[ "$a" == "--fail-fast" ]] && fail_fast=1; done
  ensure-sync
  local rc=0
  _ws_vitest "$fail_fast" || rc=1
  return "$rc"
}

_vendors_run() {
  for v in "${_vendors[@]}"; do
    (
      cd "$v"
      run "$@"
    )
  done
}

# vendor/* 是 **git subtree**（2026-11-28 从 submodule 改来，##44）：内容是本仓历史的一部分，
# 没有独立的 .git、没有指针要更新 —— 新 worktree checkout 完就躺在盘上，**不需要联网**。
#   升级上游：./sha.sh vendor pull   （git subtree pull --squash；只在想升级时跑，需要网络）
#   改 vendor 代码：直接改 → 当普通文件提交（想回推上游才用 git subtree push）
# 为什么换：submodule 每次新 worktree 都要 `submodule update --init` 走一遍网络，弱网下
# 挂几十秒到失败，而内容其实本可以随 checkout 一起下来。
vendor.exec()   { _vendors_run command "$@"; }
vendor.status() { _vendors_run git status; }
# 注册在文件下方的命令区（`vendor.pull`），这里只放实现。
vendor.pull() {
  run git subtree pull --prefix=vendor/sha git@github.com:diy-agent/sha.git main --squash
}

####################################################
# Python 包发布
####################################################
# 编各能力包的 dist/（Node 可直接 import 的 ESM + .d.ts，##453；产物一律落临时目录）。
# 名单与顺序都由 scripts/build-order.mjs 算：入选 = pkgs.ts/* 里 main 指 ./dist/ 的包；
# 顺序 = 内部 @diy/* · @diy-agent/* 依赖的拓扑序（各包 tsc 要靠被依赖包的 dist/*.d.ts 做类型
# 解析，故不能乱序、也不能并行）。
# 为什么不再手写数组：这里原先是一行 `_pkg_order=(...)`，**两次漏登记新包**（#465
# model-catalog、#469 bot）。漏登记的报错长在别处 —— build-runtime 撞见缺 dist/index.js 就喊
# 「先跑根 ./sha.sh build」，正是刚失败的那条命令，人被引去原地重跑。
# 能力包构建：**一次 `tsc -b` 编全部**（单进程 + 增量 + 依赖 DAG）。
#
# 为什么改（2026-10-31 实测本机）：原先是 bash 循环、每包一个 `bash sha.sh build`（内含 `npx tsc`）——
# 每包光进程启动就 ~1.9s（bash + sha 引擎 1.0s、node + npx + tsc 0.9s），25 个包 ≈ 60s，
# 真正在编译的不到三分之一。改成单进程后：冷 ~4s / 热 ~0.4s，改一个包只重编它与**依赖它的**。
# 顺序与 references 由 `scripts/gen-tsconfig-build-all.mjs` 生成（幂等；手改漂移由 check 拦）。
sha.def "build-pkgs" \
  --desc "只编能力包（pkgs.ts/*）的 dist/ —— 改包后单独跑它最快"

#: vendor/sha（git subtree）升级：把上游拉到当前
#: 用法: ./sha.sh vendor pull
#: 只在想升级框架时跑（需要网络）；新 worktree 建出来就有内容，不跑这个。
sha.def "vendor.pull" --desc "把 vendor/sha 上游拉到当前（git subtree --squash，需要网络）"

build-pkgs() {
    run node scripts/gen-tsconfig-build-all.mjs
    run npx tsc -b build/tsconfig.build-all.json
    # tsc 之后的**额外**步骤（生成发行形态 package.json）：只有这几个包有，仍由各包自己拥有。
    # 为什么不跟 tsc 一起批：它们是 npm 发行物的事（scripts/npm-publish.mjs），不是编译。
    # 为什么从仓根直接 node、不平进包目录再 `./sha.sh build-artifact`：后者每包多一个
    # bash + sha 引擎（~1s），三个包就是 3s —— 实测占了热构建的一半（2026-10-31）。
    local _p
    for _p in pkgs.ts/core/rpc pkgs.ts/core/dev-paths; do
        run node scripts/npm-publish.mjs "$_p" --prepare-only --out=dist
    done
    # 模型规格快照也住在 dist/ 里：tsc 只写 .js/.d.ts，不会生成它。
    # 缺了就是「编译成功、目录空着」这种最难查的状态，所以这里补一道（一天内自动跳过）。
    gen-models
    # profile（apps/*）**不进** build-pkgs：它们是产物入口不是能力包，按需各自 ./sha.sh build
}

sha.def "dist-fresh" \
  --opt "--build:bool:发现不新就先 build-pkgs（增量）再复查" \
  --desc "查 dist 是否新于源码（运行时读 dist；dev 与 check 都靠它）"

# 为什么要这个命令：dev / check 都只看 src 的类型，而 30+ 个包**运行时读 dist** ——
# 合了别人的改动却没 build 时，本地跑的是旧产物，且没有任何提示（2026-11-26 实测事故）。
# `--build` 是 dev 用的姿势（发现不新就补一次，热路径 ~0.4s）；check 用裸跑 = 只拦不修。
dist-fresh() {
  local build
  sha.parse "$@" || return $?
  if node scripts/check-dist-fresh.mjs; then return 0; fi
  if (( build )); then
    echo "── dist 不新，先重建能力包（增量）"
    build-pkgs
    return
  fi
  return 1
}

sha.def "build" \
  --arg "TARGET:dev（缺省）| prod | <app 名>" \
  --desc "构建产物。dev（缺省）/pkgs = 开发前置（只编能力包 dist）；prod/apps = 生产完整产物（与用户安装同构）；<app 名> = 只建那一个 app"

build() {
    # `sha.parse` 把位置参数写回同名 local（漏 `local` 会当场报错）
    local TARGET
    sha.parse "$@" || return $?
    ensure-sync
    # ① 能力包 dist/：**开发就必需**（各包 package.json 的 main/exports 指 dist/*.js，tsc 与 vite
    #    都从 dist 解析，缺了就红一片 —— ##453 方案 B 的代价）。这一步永远跑。
    build-pkgs
    # ② 产物有两档，用**目标词**分开，不再靠人记「build 缺省到底建不建 app」：
    #    · dev / pkgs —— 开发前置，快；diy 用 `./sha.sh dev` 跑源码（vite HMR），不需要产物
    #    · prod / apps —— 生产完整产物，与用户安装同构（diy = build/prod/{web,server,cli}）
    #    · <app 名> —— 只建那一个 app（调它的 sha.sh build）
    local target="${TARGET:-}"
    case "$target" in
        "" | dev | pkgs) return 0 ;;
        prod | apps | all) _build_apps ;;
        *)
            if [[ -f "apps/$target/sha.sh" ]]; then
                run "apps/$target/sha.sh" build
                return $?
            fi
            # pkgs.ts 里的包也可能是构建目标（两层：pkgs.ts/<组>/<包>）
            local pkgs_match
            pkgs_match=$(ls -d "pkgs.ts/"*/"$target/sha.sh" 2>/dev/null | head -1 || true)
            if [[ -n "$pkgs_match" ]]; then
                run "${pkgs_match%sha.sh}sha.sh" build
                return $?
            fi
            local apps_list
            apps_list=$(ls -d apps/*/ | sed 's#apps/##;s#/$##' | tr '\n' ' ')
            printf '%s\n' "${error}不认识 build 目标：${target}${reset}" >&2
            printf '  可用：dev / prod / %s\n' "${apps_list% }" >&2
            return 2
            ;;
    esac
}

# ── 发布打包（dist）───────────────────────────────────────────────────────────
#
# 为什么需要一个**根** dist：发布物不止「编译一下」——
#   ① 生成物（假日表 / 主题 CSS …）必须先重算，否则打进去的是旧数据；
#   ② 能力包 dist 必须先编（apps 的 build 读 pkgs 的 dist）；
#   ③ 各 app 的打包姿势可能不同（diy 是 build/prod；那份 electron-builder 已随 diy-app 删除）。
# 这些步骤靠人记一定会漏；机器发现（哪个 workspace 声明了 gen() / dist() 就跑哪个）不会。
#
# 用法：./sha.sh dist [--app <name>] [--skip-gen] [-- <app dist 参数>]
#   --app     只打某个 app（缺省：所有声明了 dist() 或 build() 的 apps）
#   --skip-gen 跳过 gen（离线 / 已确认生成物新鲜时用）
#   -- 之后原样透传给 app 的 dist（例如 electron-builder 的 --mac --dir）
sha.def "dist" \
  --opt "--app:string:只打某个 app（缺省全部）" \
  --opt "--skip-gen:bool:跳过生成物重算（离线）" \
  --desc "发布打包：重算生成物（gen）→ 能力包 dist → 各 app 的打包产物"

# 所有声明了 gen() 的 workspace 都重算一遍（顺序 = _workspaces 的顺序）
_run_gens() {
    local ws
    for ws in "${_workspaces[@]}"; do
        [[ -f "${ws}sha.sh" ]] || continue
        grep -qE '^gen\(\)' "${ws}sha.sh" || continue
        echo "${info}gen（发布前重算生成物）：${ws}${reset}"
        run "${ws}sha.sh" gen
    done
}

# 各 app 的打包：有 dist() 用 dist()，否则至少 build()（没有可选）
_dist_apps() {
    local only="$1"
    shift
    local a name
    for a in apps/*/; do
        [[ -f "${a}sha.sh" ]] || continue
        name="$(basename "$a")"
        [[ -z "$only" || "$only" == "$name" ]] || continue
        if grep -qE '^dist\(\)' "${a}sha.sh"; then
            echo "${info}dist：${name}${reset}"
            run "${a}sha.sh" dist "$@"
        elif grep -qE '^build\(\)' "${a}sha.sh"; then
            echo "${info}dist：${name}（无 dist()，只 build）${reset}"
            run "${a}sha.sh" build
        fi
    done
    # pkgs.ts 里声明了 dist() 的包（可执行发行包也可能住 pkgs.ts/app/，如 diy）
    for a in pkgs.ts/*/*/; do
        [[ -f "${a}sha.sh" ]] || continue
        name="$(basename "$a")"
        [[ -z "$only" || "$only" == "$name" ]] || continue
        grep -qE '^dist\(\)' "${a}sha.sh" || continue
        echo "${info}dist：${name}${reset}"
        run "${a}sha.sh" dist "$@"
    done
}

dist() {
    local app="" skip_gen=0
    local -a rest=()
    while (($#)); do
        case "$1" in
            --app)
                [[ -n "${2:-}" ]] || { echo "${error}用法：./sha.sh dist --app <name>${reset}" >&2; return 2; }
                app="$2"
                shift 2
                ;;
            --app=*) app="${1#--app=}"; shift ;;
            --skip-gen) skip_gen=1; shift ;;
            --) shift; rest+=("$@"); break ;;
            *) rest+=("$1"); shift ;;
        esac
    done

    ensure-sync
    if (( !skip_gen )); then
        _run_gens
        echo "${info}gen 完成：若生成物有更新，发布前记得一起提交（git status）${reset}"
    else
        echo "${warning}跳过 gen（--skip-gen）${reset}"
    fi
    # ① 能力包先编：apps 的 build 会读 pkgs 的 dist/
    build-pkgs
    # ② 各 app：dist() 自带 build；没有 dist() 的只 build
    _dist_apps "$app" "${rest[@]}"

    echo "${info}发布打包完成${reset}"
}

# profile 构建：只挑 apps/* 里声明了 build() 的（= 有产物要建）。
# apps/chat|minimal|web 是历史残留（git 无跟踪、无 package.json / sha.sh），自然跳过。
_build_apps() {
    # 各 app 的 build **并行**：各自独立的 vite 打包（互不读对方产物），串着跑 = 白白相加。
    # 输出会交错，但每行都带 app 路径前缀（run 打印的命令），出错时看 `✗` 行定位。
    local a p rc=0 name
    local -a pids=()
    for a in apps/*/; do
        [[ -f "${a}sha.sh" ]] || continue
        grep -qE '^build\(\)' "${a}sha.sh" || continue
        name="${a#apps/}"; name="${name%/}"
        ( run "${a}sha.sh" build ) &
        pids+=("$!")
    done
    for p in "${pids[@]:-}"; do
        [[ -n "$p" ]] || continue
        wait "$p" || rc=1
    done
    return "$rc"
}

ci() {
    clean
    test
    # 生产完整产物：CI 要验的是产物态（迁移闸门 e2e / 发布前），不是开发前置的 pkgs dist
    build prod
    echo "${info}生产产物:${reset}"
    run find apps -maxdepth 3 -type d -path '*/build/prod'
}

# 发布到 npm（@diy-agent scope）。清单**只在一处**（scripts/publish-targets.mjs）：
# 发版工具 release.mjs 也要用它挑 bump 对象，两份必漂。
# 先 build-pkgs（全部目标的 dist/ 由 tsconfig.build-all 一次编），再逐个包走 npm-publish.mjs ——
# 不再依赖每包自己的 sha.sh publish（43 个目标逐个加子命令只会漂）。

# 发版工具（##522）：bump 版本 + 同步仓内引用 + 看谁还没发。改文件不提交，发布仍走 publish。
sha.def "release" --desc "发版工具：status | sync-lock | bump …（应急）| dev … | self-test"
release() { run node scripts/release.mjs "$@"; }

publish() {
  # 清单懒加载（每个子命令都起一个 node 进程不值）：只在真发布时才读。
  local -a _npm_publish_pkgs
  readarray -t _npm_publish_pkgs < <(node scripts/publish-targets.mjs)
  # CI（github-actions-cicd）里没有 ~/.bashrc 与 token ⇒ 跳过而非报错；本地有 token 照发
  if [[ -z "${NPM_PUBLISH_TOKEN:-}" ]] && ! grep -q '^export NPM_PUBLISH_TOKEN=' "$HOME/.bashrc" 2>/dev/null; then
    echo "${warning}跳过 npm 发布：未找到 NPM_PUBLISH_TOKEN（环境变量或 ~/.bashrc）${reset}"
    return 0
  fi
  build-pkgs || return $?
  for ws in "${_npm_publish_pkgs[@]}"; do
    echo "${info}publish: $ws${reset}"
    run node scripts/npm-publish.mjs "$ws" --out=dist "$@" || return $?
  done
}

sha.def "publish.app" --desc "发一个 app 到 npm（缺省 diy；可加 --app <name>（apps/<name> 或 pkgs.ts/app/<name>）/ --prepare-only / --dry-run）"

# app 发布 = scripts/npm-publish-app.mjs（能力包走上面的 publish 清单，apps 不在清单里）。
# 在这里收成 `./sha.sh publish app [--app <name>] …`，人不用再去记脚本路径。
publish.app() {
  local app_name="diy"
  local -a rest=()
  while (($#)); do
    case "$1" in
      --app) [[ -n "${2:-}" ]] || { echo "${error}用法：./sha.sh publish app [--app <name>] [--prepare-only|--dry-run]${reset}" >&2; return 2; }
             app_name="$2"; shift 2 ;;
      --app=*) app_name="${1#--app=}"; shift ;;
      *) rest+=("$1"); shift ;;
    esac
  done
  # app 可能在 apps/<name>（diy）或 pkgs.ts/app/<name>（Electron 薄壳 diy）
  local app_dir=""
  for cand in "apps/$app_name" "pkgs.ts/app/$app_name"; do
    if [[ -d "$cand" ]]; then app_dir="$cand"; break; fi
  done
  [[ -n "$app_dir" ]] || { echo "${error}✗ 没有这个 app：${app_name}（查 apps/<name> 或 pkgs.ts/app/<name>）${reset}" >&2; return 2; }
  run node scripts/npm-publish-app.mjs "$app_dir" "${rest[@]}"
}

# mono所有workspace的ci持续集成,包括check;test;
github-actions-cicd()    {
    # github actions 安装 playwright 依赖
    uv run playwright install chromium --with-deps
    ci
    publish
}

# lab：HMR 开发实例（人看效果 / agent 实验都用它），数据根 run/<app>/lab，与 test/staging 隔离。
# lab [--app <name>]：缺省起 diy；其它 app 走 apps/<name>/sha.sh lab
lab()     {
    local app_name="diy"
    while (($#)); do
        case "$1" in
            --app) [[ -n "${2:-}" ]] || { echo "${error}用法：./sha.sh lab --app <name>（可用：$(_apps_list)）${reset}" >&2; exit 2; }
                   app_name="$2"; shift 2 ;;
            --app=*) app_name="${1#--app=}"; shift ;;
            *) break ;;
        esac
    done
    ensure-sync
    if [[ -x "apps/$app_name/sha.sh" ]]; then
        "apps/$app_name/sha.sh" lab "$@"
        exit $?
    fi
    echo "${error}✗ 没有这个 app：${app_name}（可用：$(_apps_list)）${reset}" >&2
    exit 2
}
# seed：把**示例容器**种进开发数据根（diy 的 lab）。
#
# 为什么它在这里而不在应用启动路径（2026-11-29 用户裁）：示例 / 测试数据进 core 代码的后果是
# 「删不掉的房间」—— diy 的 seed() 曾无条件把 proj:diy / proj:notes / task:t-001 写回去。
# 示例只应该是**开发材料**：显式跑一条命令才出现。实现见 apps/diy/sha.sh::seed。
seed() {
  local app_name="diy"
  local -a rest=()
  while (($#)); do
    case "$1" in
      --app) [[ -n "${2:-}" ]] || { echo "${error}用法：./sha.sh seed --app <name>${reset}" >&2; exit 2; }
             app_name="$2"; shift 2 ;;
      --app=*) app_name="${1#--app=}"; shift ;;
      *) rest+=("$1"); shift ;;
    esac
  done
  if [[ ! -x "apps/$app_name/sha.sh" ]]; then
    echo "${error}✗ 没有这个 app：${app_name}（可用：$(_apps_list)）${reset}" >&2
    exit 2
  fi
  ensure-sync
  "apps/$app_name/sha.sh" seed "${rest[@]}"
  exit $?
}
# apps/ 下可起的 app 名（给 --app 的报错与提示用）
_apps_list() { for d in apps/*/; do [[ -f "$d/sha.sh" ]] && basename "$d"; done | tr '\n' ' '; }
# preview：编译后运行（无 watch）的稳定实例 —— 长会话 / 人要持续对话时用它，改码不打断。
preview() {  ensure-sync; DIY_VARIANT=preview apps/diy/sha.sh preview "$@"; }


####################################################
# ── 低频 / 内部命令的帮助声明（集中放，2026-11-29 ##49）──
# 这些命令的实现散在上面（有的很早就写了），但它们**没在帮助里留 desc** —— `-hh` 只列名字，
# 人看不出「什么时候用、跟隔壁那条什么区别」。集中补一批，判据是：一句话说清「干什么 +
# 什么场景用它 / 它和谁容易混」。
sha.def "sync-deps" --desc "只装依赖（= sync 去掉 gen-models 与数据根投影）；同步闸门内部调它，人一般不用直接跑"
sha.def "sync-status" --desc "只读：node_modules / workspace 链接 / sync 印记是否落后（落后时非零退出）"
sha.def "ensure-sync" --desc "同步闸门：入口发现落后就自动补（build / check / test / lab 内部会调）"
sha.def "test-unit" --desc "只跑单测（各 workspace 的 vitest）"
sha.def "link" --desc "装成本机全局命令：先 build prod（完整产物）再 npm link —— 换 worktree 后想让全局命令指过来时用"
sha.def "unlink" --desc "撤销 link（npm unlink -g）"
sha.def "exec" --desc "在每个 workspace 里跑同一条命令（纯批量，不做别的）"
sha.def "lab" --opt "--app:string=diy:要起哪个 app（目前只有 diy）" --desc "起开发实例：缺省 diy（或进 apps/diy 跑 ./sha.sh dev）
⚠️ 这是个**长时间跑的进程**：别把它接进 head/tail 这类会在拿到头几行后就关管道的命令
（2026-12-10 实测：./sha.sh dev … 接 head -40，拿到 40 行就关管道 → SIGPIPE 把服务带走，
看上去像“服务自己崩了”）。要后台起就 > 日志文件 2>&1 &，看日志用 tail。"
sha.def "seed" --opt "--app:string=diy:要种哪个 app（目前只有 diy）" --desc "把示例容器种进开发数据根（diy 的 lab；幂等）—— 示例数据只住这条，启动路径不种"
sha.def "preview" --desc "编译后运行 diy 的稳定实例（无 watch；长会话用它，改码不打断）"
sha.def "publish" --desc "把可发布包推到 npm（需 NPM_PUBLISH_TOKEN；无 token 时跳过而不报错）"
sha.def "ci" --desc "本地跑一遍完整流水：clean → test → build prod（生产产物）→ 列产物（会重装依赖，耗时长）"
sha.def "github-actions-cicd" --desc "GitHub Actions 专用入口：装 playwright 依赖 → ci → publish"
sha.def "vendor" --desc "vendor/ 下的第三方镜像代码（sha 框架）：看状态 / 升级 / 在它里面跑命令"
sha.def "vendor.exec" --desc "在 vendor/* 目录里跑一条命令"
sha.def "vendor.status" --desc "看 vendor/* 的 git 状态（subtree 后就是本仓那个目录的状态）"

# app entry script & _root cmd
####################################################

# preview（2026-10-23 恢复，##404）：编译后运行的稳定实例，无 watch。见 apps/diy/sha.sh::preview。

# ── 帮助：按用途分组（覆盖框架的平铺列表）─────────────────────────────────────
#
# 框架默认把二十多条命令平铺成一张表，看不出「我该用哪个」—— 这里按「什么时候用」分组；
# 子命令层的帮助仍转给框架默认实现。
# 新增命令时记得往下面某一组里加 —— 漏加的后果是它在 -h 里消失（不会报错）。
_sha_help_group() {
  local title=$1 c desc detail usage
  shift
  echo
  echo "${title}："
  for c in "$@"; do
    _sha_opt_meta "$c" desc detail usage
    printf '  %-20s %s\n' "$c" "${desc:-（无说明）}"
  done
}

_sha_help_list() {
  local path=$1 depth=${2:-1}
  if [[ -n "$path" ]]; then
    # 子命令层（如 vendor）：照框架默认 —— 扫 #: 注释 + 列 commands:
    local -A seen=()
    _sha_help_segs "$path" seen
    (( ${#seen[@]} )) || return 0
    _sha_help_scan "$path" "$depth"
    echo
    echo "commands:"
    _sha_help_rows "$path" "$depth" ""
    return 0
  fi
  _sha_help_group "日常（改代码时最常用）" sync build check test fix lab seed
  _sha_help_group "构建与产物" build-pkgs build dist dist-fresh gen-models
  _sha_help_group "依赖与同步" sync sync-deps sync-status ensure-sync link unlink
  _sha_help_group "发布" release publish ci github-actions-cicd
  _sha_help_group "维护" clean exec vendor preview test-unit migrate standards doc-stats worktrees
  if (( depth == 0 )); then
    # -hh：展开有子命令的几族（check / test / vendor）；别的都是叶子命令
    echo
    echo "check 的子命令："
    _sha_help_rows "check" 1 ""
    echo
    echo "test 的子命令："
    _sha_help_rows "test" 1 ""
    echo
    echo "vendor 的子命令："
    _sha_help_rows "vendor" 1 ""
    echo
    echo "migrate 的子命令："
    _sha_help_rows "migrate" 1 ""
    echo
    echo "publish 的子命令："
    _sha_help_rows "publish" 1 ""
  fi
  echo
  echo "看单条：./sha.sh <命令> -h      看全部（含子命令）：./sha.sh -hh"
}

# ── 机器级重活锁（2026-12-13）────────────────────────────────────────────
#
# 为什么：`check` / `test` / `build` 都是 `tsc -b` + 全量 vitest，8 核机器上一次就吃满。
# 六个会话并行时各自跑一次，load1 实测冲到 348（8 核），而**它们本来不需要并行** ——
# 谁先谁后都行，只要别叠在一起。而并发跑还会互相拖慢（tsc 抢锁 + vitest worker 抢 CPU），
# 表现为「每个都慢 3 倍」。
#
# 做法：`mkdir` 原子占位（macOS 没有 flock）+ 写 pid 判活体（Ctrl-C / kill -9 留下的残锁
# 会被下一个自动清掉）+ 超时。锁放在用户级 $TMPDIR，**跨仓库共用**（同一台机器上的多个仓库）。
# 绕过：`DIY_HEAVY_LOCK=0 ./sha.sh check`；等待上限：`DIY_HEAVY_LOCK_TIMEOUT=<秒>`（缺省 3600）。
_HEAVY_LOCK_DIR="${TMPDIR:-/tmp}/diy-heavy.lock"
_heavy_lock_acquire() {
  local who="$1" waited=0
  [[ "${DIY_HEAVY_LOCK:-1}" == 0 ]] && return 0
  while ! mkdir "$_HEAVY_LOCK_DIR" 2>/dev/null; do
    local pid
    pid="$(cat "$_HEAVY_LOCK_DIR/pid" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && ! kill -0 "$pid" 2>/dev/null; then
      rm -rf "$_HEAVY_LOCK_DIR"
      continue
    fi
    if (( waited % 15 == 0 )); then
      printf '%s排队：另一个 `%s` 正在跑（已等 %ss）%s\n' "${info:-}" \
        "$(cat "$_HEAVY_LOCK_DIR/who" 2>/dev/null || echo '重活')" "$waited" "${reset:-}" >&2
    fi
    sleep 1
    waited=$((waited + 1))
    if (( waited > ${DIY_HEAVY_LOCK_TIMEOUT:-3600} )); then
      printf '%s排队超时：`%s` 等了 %ss 还没轮上（DIY_HEAVY_LOCK_TIMEOUT 可调）%s\n' "${warn:-}" "$who" "$waited" "${reset:-}" >&2
      return 1
    fi
  done
  echo $$ > "$_HEAVY_LOCK_DIR/pid"
  echo "$who" > "$_HEAVY_LOCK_DIR/who"
}
_heavy_lock_release() {
  [[ -d "$_HEAVY_LOCK_DIR" ]] && [[ "$(cat "$_HEAVY_LOCK_DIR/pid" 2>/dev/null)" == "$$" ]] && rm -rf "$_HEAVY_LOCK_DIR"
  return 0
}

# 只锁「吃了整机 CPU」的那几条：别的命令（exec / logs / 查数据）排队只会让人干等。
case "${1:-}" in
  check | test | test-unit | build | build-pkgs | dist | release | sync | sync-deps)
    _heavy_lock_acquire "$*" || exit $?
    trap '_heavy_lock_release' EXIT
    ;;
esac

sha "$@"
