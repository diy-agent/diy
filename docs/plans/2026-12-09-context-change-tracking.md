# 变量树的变更机制：表结构设计（2026-12-09）

> 状态：**草稿**（只到表结构 + 写入/读取判据，未写代码）
>
> 账本：u5（对应 u3「help 段补齐」已落地的那个不变量：**vars 怎么变都不许重写 system**）。
> 承接：`docs/plans/2026-12-09-storage-convergence.md`（唯一真源 + 派生表）、
> `pkgs.ts/agent/context/src/changelog.ts`（diy-app 的 jsonl 版变更历史）。
>
> **数字时刻**：文中实测均来自本机 `~/.diy2/sessions/*.jsonl` 与 `~/.diy2/diy2.db` 的只读扫描，
> 时刻 **2026-12-09 23:00 前后**；取法逐条列在 §6，可当场重跑（库是活的，数字会变）。

## 0. 一句话

diy2 现在能回答「这一步发了多少字节」，**回答不了「为什么变」**：

```
system 段 某会话 5 个不同 hash —— 哪一步变的？不知道
user 增量 6544 次 —— 谁引起的、改了哪个单元？不知道
```

要补的是**每次真发的一步**在库里留一行：谁、哪一轮、第几步、system 是否被打断（= 缓存是否废）、
以及**变了哪几个原子单元、从什么变成什么**。

## 1. 先定「机制」：一张变化事实表 + 两张派生

三个概念别混（diy-app 的老实现就是混了才要分三份文件）：

| 概念 | 回答什么 | 频率 | 体量（实测） |
|---|---|---|---|
| **system 全文** | 这一步发出去的提示词长什么样 | system 变了才换 | 去重后 4.3MB / 10281 步 |
| **step 事实** | 这一步有没有变、缓存断没断 | 每步一行（含没变） | ~100 B/行 |
| **change 事实** | 变了哪几个单元、旧→新 | **有变才写** | 中位 358 B/行（jam diy-app 存量口径） |

### 判据（沿用 storage-convergence 那一条）

> 这张表丢了能不能从别处完整重建？能 → 派生表（可丢）；不能 → 必须建（它才是真源）。

- `ctx_step` / `ctx_change`：**不能重建**（投递事实只存在于真发那一刻）→ 真源，必须建。
- `ctx_system`：`text` 是**大对象**，按内容寻址去重（本机已有 `~/.diy2/blobs/` 这套机制，实测 159MB 在用）。
  表里只留 `hash → bytes` 与全文指针，本身是 `blobs` 的索引 → 派生（丢了能从 blobs 重建索引）。

## 2. 表结构

```sql
-- ① system 全文（内容寻址，一份内容一行；main 库实测 10281 步只有 88 份不同的 system）
CREATE TABLE IF NOT EXISTS ctx_system (
    hash      TEXT PRIMARY KEY,          -- sha256(text) 前 16 位（与 request 记录同口径的短 hash 放宽到 16）
    bytes     INTEGER NOT NULL,          -- UTF-8 真字节（不是 .length —— 中文差 3 倍）
    text      TEXT NOT NULL,             -- 全文（`help:` + `vars:` 信封）
    wire_version TEXT NOT NULL,          -- 编码版本：变了 = 前后不可比
    first_at  INTEGER NOT NULL           -- 首次出现（排查「这份 system 是谁先发的」）
);

-- ② 一次真发一步（含「什么都没变」的步 —— 否则算不出变化率）
CREATE TABLE IF NOT EXISTS ctx_step (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,   -- 全局步序（= 本表的 append 顺序）
    at        INTEGER NOT NULL,
    room_id   TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    -- ⚠ 这里**故意不加 FK**：实测 bots 表 83 行全部不在 entities 里，加 FK 就是
    --    `FOREIGN KEY constraint failed (19)`（在 /tmp 的副本上验过）。详见 §5。
    bot_id    TEXT NOT NULL,
    turn      INTEGER NOT NULL,
    turn_id   TEXT NOT NULL,
    step      INTEGER NOT NULL,                    -- 轮内步序（0 起，与 ai-sdk 的 stepNumber 同口径）
    model     TEXT,
    system_hash TEXT NOT NULL REFERENCES ctx_system(hash) ON DELETE RESTRICT,
    -- 与**本会话上一步**的 system_hash 比：1 = 段首快照被重建（前缀缓存从这里断开）
    system_changed INTEGER NOT NULL,
    delta_bytes INTEGER NOT NULL,                 -- 本步变量增量字节；0 = 没变、没注入
    -- 增量全文：≤2KB 存全（实测中位 2101 B），超出的只存前 2KB，全文另落 blobs
    delta_text TEXT,
    delta_blob TEXT,                              -- 超长增量的全文牛标（`blobs/…` 相对路径）
    wire_version TEXT NOT NULL,
    UNIQUE(room_id, bot_id, turn_id, step)        -- 重试不重复记（同一步幂等 upsert）
);
CREATE INDEX IF NOT EXISTS ctx_step_session ON ctx_step(room_id, bot_id, id);
CREATE INDEX IF NOT EXISTS ctx_step_turn    ON ctx_step(turn_id);

-- ③ 一个原子单元的一次变化（有变才写；一行 = 一个 path）
CREATE TABLE IF NOT EXISTS ctx_change (
    step_id  INTEGER NOT NULL REFERENCES ctx_step(id) ON DELETE CASCADE,
    path     TEXT NOT NULL,          -- 原子单元（`delivery.ts::PLACE_CANDIDATES`，如 task.body / units）
    kind     TEXT NOT NULL,          -- add / update / remove
    before   TEXT,                   -- 一行摘要（`summarizeValue` 口径；长值截断）
    after    TEXT,
    truncated INTEGER NOT NULL DEFAULT 0,  -- 1 = 摘要不是全文（全文在 ctx_step.delta_text / blobs）
    before_hash TEXT, after_hash TEXT      -- 值 hash：判「同一个单元先后变过几次」
);
CREATE INDEX IF NOT EXISTS ctx_change_step ON ctx_change(step_id, path);
CREATE INDEX IF NOT EXISTS ctx_change_path ON ctx_change(path, step_id);
```

### 为什么不是「照抄 diy-app 的 jsonl」

| | diy-app（`local/<…>/changelog.jsonl`） | 这里 |
|---|---|---|
| 形态 | 一行一条记录，`data.changes[]` 内嵌数组 | 一个 change 一行（`ctx_change`） |
| 为什么能这么存 | 只给 UI 顺序回放用（变更历史表格） | 要能**按 path 查**：「`task.body` 这一周改过几次」 |
| 现状 | 本机存量只有 7 条（lab 试过），中位 358 B | 生产会到万级 |

**内嵌数组 = 只能顺序读**：要回答「某个单元历史上变过几次」必须把整份 jsonl 读进内存再过滤。
一行一 change 是同一个事实的**规范化**，代价只是多一列 `step_id`。

## 3. 写入判据（什么时候写哪一张）

```
每步真发（prepareStep 之后、请求之前）：
  system 出现在 ctx_system 里？否 → 写一行
  写一行 ctx_step（system_changed = 与上一份比是否不同）
  本步增量 changesOf(prev, next) 为空？是 → 不写 ctx_change（**0 行**）
  否则每个变化单元写一行 ctx_change
```

三条实测支撑：

1. **`ctx_step` 必须含「没变」的步**。main 库 10281 步里有 delta 的只 6544 步（其余 36% 没变）——
   只写有变的，就永远算不出「多少比例的步白跑了一次上下文装配」。
2. **`ctx_change` 有变才写**。diy-app 的判据（`changelog.ts` 头注「有变才写」）照搬：
   无变的步不进变更历史，否则「每步都有变化」= 真变化被淹掉。
3. **`ctx_system` 命中率极高**：10281 步只有 88 份不同 system（去重后 4.3MB，全存要 463MB）。
   按内容寻址直接省掉 99.1%。

### 与「唯一真源 = events」的关系

`storage-convergence.md` 说最终是「一份事件流 + 派生表」。这两张表的落法二选一，**建议 (a)**：

- **(a) 独立表（本文默认）**：`ctx_step` / `ctx_change` 只服务「提示词这一层」的查证，
  生命周期与 `events` 不同（events 是**房间发生的事**，这不是事，是我们自己发出去的字）。
- (b) 写进 `events`（`event='ctx.delivery'`，data 里放同构 JSON）再派生：
  好处是「一份真源」的纪律不破；代价是每条查询都要 `json_extract` + 表达式索引
  （`entity_items` 已经为此建了三条表达式索引，实测 25ms vs 8.4s，见 `db.ts:1196` 注释）。

**建议先走 (a)**：它连 events 的表都还没被当作「唯一真源」用（`events` 现在 3335 行，全是账本/日志投影，
且**房间事件流还在 `entity_items`**）。等 convergence 真动手时再把 (a) 折进 events 也不迟——
`ctx_change` 的形状与 `task.unit.updated` 那类事件的 data 完全同构，折的时候只是换写入点。

## 4. 读法（这张表要回答的问题，各给一条 SQL）

```sql
-- ① 这一步的提示词有没有被打断（= 前缀缓存断没断）：最近 20 步
SELECT step, turn_id, system_changed, delta_bytes
FROM ctx_step WHERE room_id = ? AND bot_id = ? ORDER BY id DESC LIMIT 20;

-- ② 缓存被打断的比例（本会话）
SELECT sum(system_changed) AS breaks, count(*) AS steps
FROM ctx_step WHERE room_id = ? AND bot_id = ?;

-- ③ 某个单元这一周改过几次、改成什么（**这条决定了必须一行一 change**）
SELECT s.at, s.turn_id, c.kind, c.before, c.after
FROM ctx_change c JOIN ctx_step s ON s.id = c.step_id
WHERE c.path = 'task.body' AND s.room_id = ? AND s.at > ?
ORDER BY s.id DESC;

-- ④ 哪些单元最常变（= 上下文噪声排行榜）
SELECT path, count(*) AS n FROM ctx_change WHERE step_id > ? GROUP BY path ORDER BY n DESC LIMIT 10;

-- ⑤ 某一步到底发了什么（增量全文；超长的去 blobs 取）
SELECT delta_text, delta_blob FROM ctx_step WHERE turn_id = ? AND step = ?;
```

## 5. 坑（都是实测踩到的，别重犯）

1. **`bot_id` 不能加 FK**：`bots` 表 83 行**全部不在** `entities` 里（`entities` 里 `type='bot'` 那 45 行是
   另一套 `bot-mw…` 旧 id）。在 `/tmp` 的库副本上 `PRAGMA foreign_keys=ON` 插一条带 botId 作 actor 的
   events 行，结果 = `FOREIGN KEY constraint failed (19)`。⇒ 要么不加 FK，要么先把 bot 补进 `entities`
   （那是另一件事，不在本设计的范围）。
2. **`room_id` 加 FK 是安全的**：本房间 `01a25af7…` 在 `entities` 里（`type='task'`）。
3. **`system_changed` 的比较对象是「本会话上一步」**，不是「这条房间的上一份」——
   同一房间可能多个 bot 各有一份 ContextSession（`room.ts::contextSessionOf` 按 bot 建），
   拿别人的 system 比会得到"每步都在变"的假象。
4. **增量全文别全存**：10281 步全存是 27.5MB，按 2KB 截断后 9.8MB（省 64%），中位 2101 B 本来就在 2KB 里。

## 6. 实测取法（可复核）

```bash
# ① system / 增量体量（10281 步、88 份不同 system、去重 4.3MB、增量合计 27.5MB）
python3 - <<'PY'
import json, glob, statistics
seen={}; inc=[]
for f in glob.glob('~/.diy2/sessions/*.jsonl'.replace('~','$HOME')):
    for l in open(f):
        if '"type":"request"' not in l: continue
        d=json.loads(l)
        for s in d['segments']:
            if s['kind']=='system': seen[s['hash']]=max(seen.get(s['hash'],0), s['bytes'])
            if s['kind']=='messages':
                us=[m for m in s['messages'] if m['role']=='user']
                if us and us[-1]['preview'].startswith('vars:'): inc.append(us[-1]['bytes'])
print(len(seen), sum(seen.values())/1e6, len(inc), sum(inc)/1e6, statistics.median(inc))
PY

# ② bots 表与 entities 的 FK 现实
sqlite3 ~/.diy2/diy2.db "select count(*) from bots;
                          select count(*) from bots b where b.id not in (select id from entities);"
# → 83 / 83（全部不在）

# ③ events 现状（还没被当唯一真源用）
sqlite3 ~/.diy2/diy2.db "select event, count(*) from events group by event order by 2 desc;"
```

## 7. 落地顺序（每步能单独上线）

1. **只写不读**：接 `ctx_step` + `ctx_system`（不接 `ctx_change`），第一周就能回答「多少比例的步没变」。
2. **接 `ctx_change`**：`changesOf(prev, next)` 的产物直接是这一行的形状（`type/path/data.before/after`），
   零转换。
3. **接读侧**：`api.chat.steps({ roomId, botId, limit })` + 工作台「上下文」页（对齐 diy-app 的
   「变更历史（真发轮次）」表格：轮次 / 步 / 实际请求）。
4. **再谈回放**：`ctx_change` 里 `before` 是摘要、不是全文；要完整回放还得靠 `ctx_step.delta_text`
   —— 在写清「摘要 vs 全文」之前不要承诺「能从表里重建整棵树」。
