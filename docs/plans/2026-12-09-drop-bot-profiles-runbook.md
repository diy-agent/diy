# 064 删出生模板：数据迁移步骤（runbook）

> 状态：定稿
>
> 一次性的执行手册：**照着敲就能跑完并自己验收**。设计的来龙去脉在
> `2026-12-09-storage-convergence.md`，这里只讲「怎么做、怎么确认、怎么退回去」。
>
> 代码已进 main（#809 `a18a11af`）。数字一律现查（第 3 节的三条 SQL），
> 本文不手抄库里的行数 —— 跑完就过期的东西不写进文档。

## 1. 这次迁移动什么

| 前 | 后 |
|---|---|
| `bots.profile_id` → `bot_profiles`（名字 / 颜色 / 人格 / 模型都靠继承） | `bots` 一行自带 `model_key` / `color` / `instructions` / `reasoning_effort` |
| `bot_profiles`（15 行）、`bot_profile_defaults` | **两张表消失** |

生产库实测（跑之前）：

```
bots                              80
bots 引用的模板都还在              80
bots 自身无 model_key 而模板有     80   ← 这 80 个值必须搬，否则模型选择静默回落全局默认
bot_profiles                      15
bot_profile_defaults               0
room_members 孤儿                  0
```

一句话：**每个 bot 的模型值要从模板搬到它自己那一行，然后两张模板表消失。**

## 2. 迁移做了什么（顺序不能反）

`pkgs.ts/core/migration/src/064-drop-bot-profiles.ts`

1. **加列**：`bots` 补 `color` / `instructions` / `reasoning_effort`（`model_key` 本来就有）
2. **搬值**：`bots.model_key IS NULL` 时从它的 profile 抄一份；`color` / `instructions` 同理
   （`COALESCE(b.x, p.x)` —— bot 自己填了就不覆盖，082 之后 bot 可能有自己的值）
3. **重建 `bots`**：去掉 `profile_id`（SQLite 不能对带约束的表 DROP COLUMN，只能建新表搬数据）
4. **删表**：`bot_profile_defaults`、`bot_profiles`；顺带把占位模型键 `none@none/none` 清成 NULL

**幂等判据** = `bots` 上没有 `profile_id` 列。已经重建过的库再跑直接跳过
（从旧备份恢复的库会把列带回来，所以判「列在不在」而不是「跑过没有」）。

## 3. 跑之前：备份 + 记下前值

```bash
# ① 备份（沿用 ~/.diy2/backup 的命名习惯）
cp ~/.diy2/diy2.db ~/.diy2/backup/diy2.db.before-drop-bot-profiles-$(date +%Y%m%d-%H%M%S)

# ② 记前值（跑完要拿它对比）
sqlite3 -readonly ~/.diy2/diy2.db "
select 'bots', count(*) from bots
union all select 'bots 无 model_key 但模板有', count(*) from bots b join bot_profiles p on p.id=b.profile_id
                                            where b.model_key is null and p.model_key is not null
union all select 'bot_profiles', count(*) from bot_profiles
union all select 'bot_profile_defaults', count(*) from bot_profile_defaults;"
```

期望（2026-12-09 实测）：`80 / 80 / 15 / 0`。

## 4. 执行

迁移**和应用启动绑在一起**：库有未完成的迁移时，服务起来停在迁移页（`mode: migrate`），
点「开始迁移」才跑 —— 不会在没人看着的时候自己改库。

```bash
# ① 停掉旧进程
diy2 stop --home ~/.diy2

# ② 用新代码重建产物（main 上已经是新代码）
cd ~/git/diy/diy && ./sha.sh build-pkgs

# ③ 起服务（前台；另开一个终端做第 ④ 步）
diy2 web                              # 或后台：nohup diy2 web >> /tmp/diy2.log 2>&1 &

# ④ 触发并等待
PORT=$(diy2 port --home ~/.diy2)
curl -s "http://127.0.0.1:$PORT/api/migrate/state"    # 期望 {"mode":"migrate",...}
curl -s -X POST "http://127.0.0.1:$PORT/api/migrate/start"
until curl -s "http://127.0.0.1:$PORT/api/migrate/state" | grep -q '"mode":"ready"'; do sleep 3; done
echo ready
```

也可以直接在界面上点「开始迁移」—— 与第 ④ 步等价。

> ⚠️ **不要在这个 bot 的回合里跑 `diy2 stop`**：bot 就跑在那个服务进程里，
> stop 会把承载本轮的服务杀掉，这条 tool-call 永远拿不到结果（2026-12-08 踩过）。
> 要么人在终端敲，要么排在回合结束之后。

## 5. 跑完：验收（五条，缺一条就是没成功）

```bash
sqlite3 -readonly ~/.diy2/diy2.db "
select '表还在吗（要 0）', count(*) from sqlite_master
                     where type='table' and name in ('bot_profiles','bot_profile_defaults')
union all select 'bots 行数（要 80，不能少）', count(*) from bots
union all select '没有 model_key 的 bot（要 0）', count(*) from bots where model_key is null
union all select '没有颜色的 bot（要 0）', count(*) from bots where color is null
union all select '没有人格的 bot（要 0）', count(*) from bots where instructions is null
union all select '残留占位模型（要 0）', count(*) from bots where model_key='none@none/none'
union all select 'bots 还有 profile_id 列吗（要 0）', count(*) from pragma_table_info('bots') where name='profile_id';"
```

| 判据 | 期望 | 为什么这条重要 |
|---|---|---|
| 两张表 `sqlite_master` 计数 | 0 | 这才是「删掉了」 |
| `bots` 行数 | 80（与跑前一致） | 重建表时搬丢行 = 房间没了 bot |
| 无 `model_key` 的 bot | 0 | 搬丢 = 模型静默回落全局默认，界面上看不出来 |
| 无 color / instructions | 0 | 同上，只是丢的是外观与人设 |
| 残留 `none@none/none` | 0 | 老占位值会显示成一个「配置好了」的假模型，点发送必失败 |
| `profile_id` 列 | 0 | 幂等判据本身 |

再看一眼启动日志里那行自检：

```bash
rg "迁移后自检" /tmp/diy2.log | tail -3
```

期望：**只有既有的** `orphan-entity-items×N`（这次之前就有），**不许出现**
`orphan-room-members-bot`（它以前 join `bot_profiles`，064 之后那条 SQL 已改成只 join `bots`）。

最后：打开界面发一句话，确认 bot 正常应答、署名与颜色正常。

## 6. 回滚

**这张表删了就没有 SQL 可逆**（`DROP TABLE` 之后数据不在库里），回滚 = 恢复备份：

```bash
diy2 stop --home ~/.diy2
cp ~/.diy2/backup/diy2.db.before-drop-bot-profiles-<时间戳> ~/.diy2/diy2.db
```

代码侧回滚：`git revert a18a11af`（把它重新加回来；迁移 064 的 `done()` 认「列在不在」，
所以恢复旧库之后它会重新判为未完成 —— 想彻底不跑，回滚代码就够，库不用动）。

**代价要知道**：备份是**跑之前**的库，回滚之后这一小时里新产生的消息会丢。

## 7. 踩过的坑（下次做同类迁移直接照这条走）

1. **`bots` 上还有别的迁移的 `done()` 在跑**：029 的 `done()` 里 join 了 `b.profile_id`。
   064 把列删掉之后，**每次启动**调一遍 `done()` 都会抛 `no such column: b.profile_id` —— 库直接进不去。
   修法：`done()` / `up()` 都先判 `rt.columns('bots').has('profile_id')`，没有就认「已完成」。
   **判据要跟着语义一起改**，这条 2026-11-29 已经踩过一次（当时是自检 SQL）。
2. **014 的老库路径早于 028**：`fold-bots` 跑的时候新 `bots` 表还没建，插进去会报
   `no column named domain_type`。修法：先把老表改名留档，自己把新表建出来（`IF NOT EXISTS`，
   028 见到表在会跳过）。并且要临时保留 `profile_id` 列，否则 028 建那上面索引会炸。
3. **SQLite 不能 `DROP COLUMN` 带约束的表** —— 只能「建新表 → 搬数据 → 删旧表 → 改名」。
4. **`bots_domain` 唯一索引**是 `(domain_type, domain_id)`；NULL 在 SQLite 的唯一索引里互不相等，
   所以多个 `domain_id IS NULL` 的行（全局助手、阶段 bot）不会打架 —— 这点在写测试夹具时要利用。
5. **占位模型键的清理要跟着数据落点走**：老清理逻辑瞄的是 `bot_profiles.model_key`，
   值搬到 `bots` 之后它就空了，必须在 064 里补一遍（否则生产上留着假模型）。
6. **验证必须在真实库副本上做**：`cp -R ~/.diy2 /tmp/lab264`（4 GB），起 lab 跑完整迁移，
   再查第 5 节那六条 SQL。单测绿不证明存量数据能迁（2026-11-29 的教训就是「单测全绿、生产进不去」）。
