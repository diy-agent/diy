#!/usr/bin/env bash
# migrate-home-to-diy.sh —— 产品改名 diy2 → diy 的数据根迁移（2026-12-23）。
#
# 目标布局：
#   旧 `~/.diy`（diy1 时代的数据根）整目录搬到 `~/.diy2/migration/old-diy`（备份、不删）
#   现役 `~/.diy2`（改名前后 diy2 的数据根）除 `migration/` 外的全部内容搬到新家 `~/.diy`
#   `~/.diy2/migration/` 留在原地（历史迁移备份 + 这次的 old-diy）
#   `~/.diy/dev`（实例注册表）跟着搬到新家（它的口径就是 `~/.diy/dev`，不能随旧数据归档）
#
# 必须在**实例外**跑：第一步就停本机所有实例（含正在跑的生产 5192）。在实例里跑 = 自己停自己。
# 顺序：停实例 → 构建 → 搬数据 → 起生产实例 → 探活验证。
#
# 可重跑：已迁过的步骤自动跳过；有冲突（目标已存在且不是同一次迁移）就停下报错，不猜。
#
# 用法：
#   ./scripts/migrate-home-to-diy.sh            # 真跑
#   DRY_RUN=1 ./scripts/migrate-home-to-diy.sh  # 只打印计划与前置检查
set -euo pipefail

REPO="${DIY_REPO:-$HOME/git/diy/diy}"
OLD_HOME="$HOME/.diy2"            # 现役 diy2 数据根（搬家来源）
NEW_HOME="$HOME/.diy"             # 新 diy 数据根（搬家目标）
ARCHIVE_DIR="$OLD_HOME/migration"
OLD_DIY1="$NEW_HOME"              # 旧 diy1 数据根（待归档）
OLD_DIY1_ARCHIVE="$ARCHIVE_DIR/old-diy"
CLI="$REPO/apps/diy2/bin/cli.mjs"
DRY_RUN="${DRY_RUN:-0}"

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
fail() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
run() {
    if [ "$DRY_RUN" = "1" ]; then note "[dry] $*"; else "$@"; fi
}

# ---- 0. 前置检查 -----------------------------------------------------------
say "0. 前置检查"
[ -d "$REPO/apps/diy2" ] || fail "找不到 apps/diy2：${REPO}（用 DIY_REPO=<仓根> 指路）"
[ -d "$OLD_HOME" ] || fail "$OLD_HOME 不存在 —— 没有可迁的 diy2 数据根"
mkdir -p "$ARCHIVE_DIR"

# 已经迁过？新家已有库、旧家只剩 migration/（或旧家不存在）
if [ -f "$NEW_HOME/diy2.db" ] && [ ! -f "$OLD_HOME/diy2.db" ]; then
    say "看起来已经迁过了：$NEW_HOME 有 diy2.db、$OLD_HOME 没有 diy2.db"
    SKIP_MOVE=1
else
    SKIP_MOVE=0
    if [ -f "$NEW_HOME/diy2.db" ]; then
        fail "$NEW_HOME 里已有一份 diy2.db，同时 $OLD_HOME 也还有 —— 先人工确认哪份是真数据再动"
    fi
    # 新家 ~/.diy 若存在：只允许是「尚未归档的旧 diy1 数据根」（里面不能有 diy2.db）
    if [ -e "$NEW_HOME" ] && [ ! -d "$NEW_HOME" ]; then
        fail "$NEW_HOME 已存在但不是目录"
    fi
fi
note "旧 diy1 数据根：${OLD_DIY1}（若存在）→ 归档到 ${OLD_DIY1_ARCHIVE}"
if [ -e "$OLD_DIY1_ARCHIVE" ]; then
    note "归档目标已存在 $OLD_DIY1_ARCHIVE —— 不覆盖；如确认已归档过，可手动处理旧 $OLD_DIY1"
fi
note "现役 diy2 数据根：${OLD_HOME} → 新家 ${NEW_HOME}（migration/ 留在原地）"
note "仓库 ${REPO}；CLI $CLI"
if [ "$DRY_RUN" = "1" ]; then
    note "DRY_RUN=1：只打印，不动手"
fi

# ---- 1. 停实例 -------------------------------------------------------------
say "1. 停本机所有 diy / diy2 实例"
if [ -x "$CLI" ] || [ -f "$CLI" ]; then
    run node "$CLI" stop --all || note "stop --all 返回非零（可能本来就没有实例在跑），继续"
else
    note "没有 CLI 产物（${CLI}）—— 直接用注册表兜底：下面按 pid 停"
fi
for f in "$HOME/.diy/dev/apps"/*.json "$OLD_HOME/dev/apps"/*.json; do
    [ -f "$f" ] || continue
    pid=$(sed -n 's/.*"pid":\([0-9]*\).*/\1/p' "$f" | head -1)
    [ -n "${pid:-}" ] || continue
    if kill -0 "$pid" 2>/dev/null; then
        note "kill ${pid}（$(basename "$f")）"
        run kill "$pid" || true
    fi
done
if [ "$DRY_RUN" != "1" ]; then
    for _ in $(seq 1 40); do
        left=$(pgrep -f "apps/diy2/build/prod/server/index.mjs" || true)
        [ -z "$left" ] && break
        sleep 0.25
    done
    left=$(pgrep -f "apps/diy2/build/prod/server/index.mjs" || true)
    [ -z "$left" ] || fail "实例没停干净（pid: ${left}）—— 手动处理后重跑"
    note "实例已全停"
fi
note "提醒：diy 的桌面窗口（Electron）如果开着，先关掉；它连的是这份数据根"

# ---- 2. 构建新代码 ---------------------------------------------------------
say "2. 构建（新代码要认识 ~/.diy 并挂新 bin）"
if [ "$DRY_RUN" = "1" ]; then
    note "[dry] (cd $REPO && ./sha.sh build prod)"
else
    (cd "$REPO" && ./sha.sh build prod) || fail "构建失败 —— 数据一条没动，修好再重跑"
fi

# ---- 3. 搬数据 -------------------------------------------------------------
if [ "$SKIP_MOVE" = "0" ]; then
    say "3. 归档旧 ~/.diy（diy1）"
    if [ -e "$OLD_DIY1" ]; then
        if [ -e "$OLD_DIY1_ARCHIVE" ]; then
            note "归档目标已存在 → 跳过归档（不覆盖）"
        else
            # 实例注册表住在 `~/.diy/dev`（设备级运行目录，不是 diy1 数据）—— 先挪出来跟着搬家
            if [ -d "$OLD_HOME/dev" ]; then
                note "发现 $OLD_HOME/dev 已存在（注册表在旧家）—— 用它即可，unused"
            fi
            if [ -d "$OLD_DIY1/dev" ]; then
                if [ -e "$OLD_HOME/dev" ]; then
                    note "$OLD_HOME/dev 已存在 —— 丢弃旧 diy1 的 dev/（只留现役注册表）"
                    run rm -rf "$OLD_DIY1/dev"
                else
                    run mv "$OLD_DIY1/dev" "$OLD_HOME/dev"
                    note "保留现役注册表：$OLD_DIY1/dev → $OLD_HOME/dev"
                fi
            fi
            run mv "$OLD_DIY1" "$OLD_DIY1_ARCHIVE"
            note "$OLD_DIY1 → $OLD_DIY1_ARCHIVE"
        fi
    else
        note "$OLD_DIY1 不存在 —— 无需归档"
    fi

    say "3b. 现役 diy2 数据 → ~/.diy"
    run mkdir -p "$NEW_HOME"
    # 把 ~/.diy2 下除 migration/ 以外的所有条目（含隐藏文件）挪进 ~/.diy
    shopt -s dotglob nullglob
    for entry in "$OLD_HOME"/*; do
        base="$(basename "$entry")"
        [ "$base" = "migration" ] && continue
        if [ "$DRY_RUN" != "1" ] && { [ -e "$NEW_HOME/$base" ] || [ -L "$NEW_HOME/$base" ]; }; then
            fail "目标已存在：$NEW_HOME/$base —— 不覆盖，先人工确认"
        fi
        run mv "$entry" "$NEW_HOME/"
    done
    shopt -u dotglob nullglob
    note "$OLD_HOME/*（除 migration）→ $NEW_HOME"

    # 兼容：给新 home 留一个 migration 软链指到归档区（工具/文档里仍用 ~/.diy2/migration 也行）
    if [ ! -e "$NEW_HOME/migration" ]; then
        run ln -s "$ARCHIVE_DIR" "$NEW_HOME/migration"
        note "兼容软链：$NEW_HOME/migration → $ARCHIVE_DIR"
    fi
else
    say "3. 搬数据 —— 跳过（已迁过）"
fi

if [ "$DRY_RUN" != "1" ]; then
    [ -f "$NEW_HOME/diy2.db" ] || fail "$NEW_HOME/diy2.db 不存在 —— 搬家结果不对，先别启动"
fi

# ---- 4. 起实例 + 验证 ------------------------------------------------------
say "4. 起生产实例"
run node "$CLI" web --mode production --home "$NEW_HOME" --detach || fail "起实例失败：看 $NEW_HOME/log 下的日志"

if [ "$DRY_RUN" != "1" ]; then
    ok=0
    info=""
    for _ in $(seq 1 60); do
        info=$(curl -s --max-time 1 http://127.0.0.1:5192/api/info || true)
        case "$info" in
            *"$NEW_HOME"*) ok=1; break ;;
        esac
        sleep 0.25
    done
    say "5. 验证"
    note "GET /api/info：${info:-（没响应）}"
    [ "$ok" = "1" ] || fail "实例起来了但自报的 home 不是 $NEW_HOME —— 看日志 $NEW_HOME/log"
    note "新家文件：$(ls -A "$NEW_HOME" | tr '\n' ' ')"
    note "旧家保留：$(ls -A "$OLD_HOME" | tr '\n' ' ')"
    note "归档：$(ls -A "$ARCHIVE_DIR" | tr '\n' ' ')"
fi

say "完成"
cat <<EOF
  回滚（任一步出错、或你想退回去）：
    # 先停实例
    node $REPO/apps/diy2/bin/cli.mjs stop --all
    rm -f ~/.diy/migration
    mkdir -p ~/.diy2 2>/dev/null || true
    shopt -s dotglob nullglob
    for e in ~/.diy/*; do [ "\$(basename "\$e")" = "migration" ] && continue; mv "\$e" ~/.diy2/; done
    shopt -u dotglob nullglob
    rmdir ~/.diy 2>/dev/null || true
    mv ~/.diy2/migration/old-diy ~/.diy   # 旧 diy1 数据根归位
    # 然后把 pkgs.ts/app/diy2-runtime/src/config.ts 的 prodHomeDir() 改回 '.diy2' 并重构建
EOF
