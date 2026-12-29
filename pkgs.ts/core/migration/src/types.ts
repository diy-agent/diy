import type { DatabaseSync } from 'node:sqlite';

/**
 * 迁移能用的能力面 —— 由 store 提供，迁移不直接摸 store 内部。
 *
 * 为什么要有这一层：迁移需要的东西分两类 ——
 *  1. **库操作**（查表名 / 查列 / 改名留档）：纯 SQL，迁移自己就能干；
 *  2. **store 语义**（老房间搬家要分配任务编号、要写导出物）：这些不是 SQL，
 *     依赖 store 的其它部件，不能塞进迁移文件里自成一体。
 * 把两类都收进这个接口，迁移只依赖接口，store 负责实现。
 */
export interface MigrationRuntime {
    db: DatabaseSync;
    /**
     * 开事务；**已在事务里就直接跑**（不嵌套）。
     *
     * 为什么要可重入：迁移器会包一层事务保证「执行 + 记账」原子，
     * 而里面搬家的代码（writeTask）平时自己也开事务 —— 不处理嵌套会撞 BEGIN。
     */
    transaction<T>(fn: () => T): T;
    hasTable(name: string): boolean;
    columns(table: string): Set<string>;
    /** 把老表改名成 `<table>_v0` 留档（改名后原表名就空出来了） */
    renameToBackup(table: string): void;
    /** 当前 schema 的落地（`CREATE TABLE IF NOT EXISTS` 一整套）—— 003 号迁移用它 */
    createSchema(): void;
    /** 老库 `rooms` 表搬家要走 store 的写入路径（编号分配 / 导出物）—— 迁移只负责触发 */
    legacyRooms(): void;
    /** `bots` → 机器人配置的折叠 —— 同上，涉及会话/消息的重写，属 store 语义 */
    foldBots(): void;
    /** 老 `journal_entries` → `journal` 表 —— 同上 */
    legacyJournal(): void;
    /**
     * 把 `sessions/*.jsonl` 的活条目导进 `bot_messages`（2026-12-12，u256）。
     *
     * 属于 store 语义而不是纯 SQL：要按 `load()` 的重放口径（最新 checkpoint + 之后的 append）
     * 才能挑出「还在上下文里的」那部分。幂等（`in` 行靠 source 唯一索引挡住重复）。
     */
    importSessions(): { files: number; rows: number };
    /**
     * model.yaml 里各账号的稳定身份（B1，迁移 155 用）：`(providerId, name) → accountId`。
     *
     * 由宿主从模型配置里读（entity-runtime 调 `@diy-agent/model-catalog` 的
     * `listAccountIdentities`，顺便把缺失的 `account_id` 生成并回写）；
     * migration 包本身零领域依赖。没提供 / 没有 model.yaml = 空数组（回填缺口保持 NULL）。
     */
    modelAccountIdentities?(): ReadonlyArray<{
        readonly providerId: string;
        readonly name: string;
        readonly accountId: string;
    }>;
    /**
     * 把每个 bot 的「旁证」（turn / collapsed / 水位 / 未闭合轮用量 / 已收尾 turnId）
     * 从日志文件搬进 `bot_session_state`（2026-12-12，u257）。搬完 `load()` 才敢只读表。
     */
    importSessionsState(): { bots: number };
    log(message: string): void;
    /**
     * 历史检索索引的**迁移期重算**（2026-12-20，批 21 / 130）：把三张源表里 `search_text IS NULL` 的行
     * 用抽取器算一遍（抽取器真源在 entity-runtime，迁移包不复制一份）。
     *
     * 为什么放 runtime：这是数据移植 —— 128 建 schema、130 在迁移里一次填完（不再靠启动后台回填，
     * 那条路曾把事件循环卡到 800–1200ms 并让 diy 整体卡顿，见 #卡了 报告）。
     * 实现在 entity-runtime/db.ts：复用 history-text.ts 的 extractItemText / extractSessionText。
     */
    reindexHistorySearch?(): { chat: number; session: number; journal: number };
    /** 长步骤上报子进度（迁移器在每次 up 前挂上，跑完摘掉） */
    progress?(done: number, total: number): void;
    /**
     * 把超阈值的工具输出正文搬出库（改写条目为 `data.output` 引用）。
     *
     * **调用时已在外层事务里**（applyMigrations 包着），实现不得自己 BEGIN —— 嵌套事务会被
     * SQLite 拒。写盘失败的单条保持原样（`failed` 计数），整条迁移不因此失败。
     */
    offloadToolOutputs(report?: (done: number, total: number) => void): {
        offloaded: number;
        bytesMoved: number;
        failed: number;
    };
    /**
     * 会话存储迁移（`session_state.entries` / `sessions/*.json` → `.jsonl`）。
     *
     * 与 `offloadToolOutputs` 同一模式：文件 IO 由宿主提供，迁移器只负责触发与记账。
     * `migrate()` 在迁移事务里跑；`DROP TABLE` 也在这里，成功后旧表才退役。
     */
    sessionStorage: {
        /**
         * 按**房间**把一个 bot 键改掉（`<room>__<from>` → `<room>__<to>`，含 .jsonl / .json）。
         *
         * 为什么按房间：一个 profile 服务多个房间，每间房的新 bot id 各不相同 ——
         * 全局改名会让第一间房把所有文件都改成自己的。
         */
        renameBotKeyInRoom(chatId: string, fromBotId: string, toBotId: string): { renamed: number; dropped: number };
        /**
         * 把 `<room>__<bot>.jsonl` 折成 `<bot>.jsonl`（去掉房间这一维）。
         *
         * 会话从「每个房间一份」改成「每个 bot 一条」时用；撞名保留 turn 大的那份。
         */
        collapseRoomKey(chatId: string, botId: string): { renamed: number; dropped: number };
        /**
         * 把某个 bot 的会话文件按**新 id** 改个名（bot id 本身换掉时用）。
         *
         * 为什么单独一条而不是复用 `renameBotKeyInRoom`：那条是「房间前缀换 bot 键」，
         * 这条是**bot 本身换了 id**（u238：`bots.id` 换成领域 id）。文件里是**引用**（按 id 索引），
         * 所以改名；正文（工具输出 / 旧结论里的老 id）不动 —— 那是当年的原话。
         */
        renameBotId?(fromBotId: string, toBotId: string): { renamed: number };
        /** 只读：还有多少旧会话（表行 + 没有 journal 的 .json） */
        legacyCount(): { rows: number; files: number };
        migrate(): { migrated: number; skipped: number; dropped: boolean };
        /** 迁移后校验（读文件，只读） */
        verify(): { ok: string; problems: string[] };
    };
}

/** 一条迁移在「迁移计划」里的样子（迁移页据此渲染「旧 → 新」对照表） */
export interface MigrationPlanLine {
    /** 旧资源（表 / 列 / 值） */
    from: string;
    /** 过完这道手续变成什么 */
    to: string;
    /** 一句话解释在干什么 */
    note: string;
    /** 旧资源有多少行；返回 -1 = 这个库里没有它 */
    rows?(runtime: MigrationRuntime): number;
    /**
     * `rows` + `detail` 的**一次算完**版本（2026-12-11）。
     *
     * 为什么要有它：有些迁移的两者来自同一次昂贵扫描（021 的 `toolOutputsToOffload`、
     * 084 的全表判定），分别写两个字段就会各扫一遍。给了 `inspect` 后，
     * `migrationPlan` 优先用它，`rows` / `detail` 只作为单项便宜钩子的回退。
     * 只读，不许有副作用。
     */
    inspect?(runtime: MigrationRuntime): { rows?: number; detail?: string };
    /**
     * 给页面看的一句**动态**说明（如「31 条 / 58.7MB」）。
     *
     * `note` 是静态文案，`rows` 只有行数；数据迁移真正让人担心的是**体积与后果**，
     * 所以留一个能读库的钩子。只读，不许有副作用。
     */
    detail?(runtime: MigrationRuntime): string;
}

export interface Migration {
    /** 稳定 id（= 执行顺序；也是 `schema_migrations` 的主键） */
    id: string;
    /** 给人看的名字（迁移页直接显示） */
    title: string;
    plan: MigrationPlanLine;
    /**
     * 这个库里这一项**现在是否已完成**。
     *
     * 两个用途（同一份判据）：
     *  - 老库基线：首次引入版本表时，老库没有记账，靠它认定「这些早就做过了」，不重放；
     *  - 迁移页状态：不用跑一遍才知道哪些已完成。
     *
     * 判据必须与 `up()` 的跳过条件一致，否则会出现「说做完了其实没做」。
     */
    done(runtime: MigrationRuntime): boolean;
    /**
     * 已记账也要每次启动重新收敛（默认只跑一次）。
     *
     * 区分两类迁移：
     *  - **历史转换**（表改名、折叠）：一次性，跑过就是跑过，不重复。
     *  - **不变量**（清占位值这类数据归一）：`done()` 就是一个便宜的查询，
     *    每次启动如果发现又不对了就再扭一遍 —— 代价小，但少了它就靠「别写进去」自律。
     */
    converge?: boolean;
    up(runtime: MigrationRuntime): void;
}

/** 一步迁移的进度事件（迁移页逐条显示） */
export interface MigrationStepEvent {
    id: string;
    title: string;
    state: 'running' | 'done' | 'skipped' | 'failed';
    changes?: number;
    note?: string;
    durationMs?: number;
    /** 同一步内的子进度（长步骤用，页面画成 n/m） */
    progress?: { done: number; total: number };
}

export type MigrationReporter = (event: MigrationStepEvent) => void;
