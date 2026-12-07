// pages.tsx —— 三个页模板 + 全部视图（**宿主侧装配**）。
//
// 这里只有**内容区**：导航不进模板 —— 它是全局层（跨页类型共享宽度与收起），住在
// App.tsx 的壳里。页模板回答的是「这一页除了导航还有什么、各自在哪、多大」。
//
// 区域一律用**概念 id** 声明（`conversation` / `detail` / `assets` / `diag`），`slot` 只说位置。
// 所以「把详情从左侧挪到右侧」= 改一个 `slot`，插在 `detail` 里的 view 一行都不用动。
//
// 页模板的差别只有一处：任务页多一个「资产」区（这一轮聊出来的东西）。这足够说明
// 「骨架按页类型定」—— 同一个区域 id 在别的页里可能根本不存在（assets 在项目页没有），
// 所以折叠入口只能长在区域自己身上：不存在的区域没有条可收，也不该有开关。
//
// 第三个模板 `generic` 兜的不是「以后再说」，而是一个**安全边界**：`Room.type` 是开放
// 字符串（`stock` 之类都可能出现），没有它时未知类型会掉进任务页，详情区拿 `TaskPanel`
// 渲染一个非任务房间 —— 那一按保存就写 `title`、清 `desc`，把别的容器的数据改脏。
// 未知类型只配一个只读信息卡。

import * as React from 'react';

import {
    addressOf,
    EntityChatApp,
    navigate,
    RoomStatusBoard,
    ShadcnSurface,
    TaskPanel,
    ArtifactsView,
    setUnitRefOpener,
    UnitBoardView,
    UnitNeedDetail,
    useAddress,
    useRooms,
    roomTitle,
    useSelectedRoom,
    ChaosPanel,
    type Room,
} from '@diy-agent/entity-chat';

import { useWb } from '@diy-agent/workbench-shell';
import { ConversationAreaBar } from './ConversationAreaBar';
import { ModelConfigView } from './ModelConfigView';
import { area, definePage, defineView, type OpenedView, type PageDef, type ViewDef } from '@diy-agent/workbench-shell';
import { BotProfilesView } from './BotProfilesView';
import { botTypeOf, botsAddressOf, SETTINGS_PAGE, SETTINGS_SECTIONS, sectionOf, visibleSettingsSections } from './settings';
import { STATUS_PAGE } from './status';
import { USAGE_PAGE } from './usage';
import { UsageView } from './UsageView';
import { FlowPage } from './FlowPage';
import { SpecPage } from './SpecPage';
import { SPEC_PAGE } from './spec';
import { WORKFLOW_PAGE } from './workflow';
import { TaskBotsView } from './TaskBots';
import { TaskWorkflowsView } from './TaskWorkflows';

// ── 页模板：位置写死，尺寸可拖 ───────────────────────────────────────────────────
//
// `modes: ['tab']` = 这个区域锁定标签页（不给切换按钮）；不写 = 三种形态都允许。
// **每个区域都有头**（单击收起 / 双击最大化都长在它身上），但单 view 的区域不给形态菜单
// —— 一个 tab 的「标签页 / 折叠 / 格子」长得一模一样，点了没反应的菜单只是噪音。
// 现在只有 diag 有多个 view，所以只有它会真的出现那颗 `⋯`。

/**
 * 中心 = 主区域：每页必备，名字是这一页围绕什么组织（这里是对话）。
 *
 * 写成函数而不是常量：两个页模板各自拿一份**独立对象** —— 区域定义是模板的真源，
 * 共享同一份会让「以后某页给 center 加个字段」悄悄改到另一页。
 */
const conversation = () =>
    area('conversation', {
        slot: 'center',
        title: '对话',
        size: 'fr',
        min: 420,
        // 表面切换（Astryx / shadcn）+ 房间菜单：用户要它们「上移为 view 级别」——
        // 长在区域标题栏右端，而不是在对话内容顶上再占一行（见 ConversationAreaBar 注释）。
        bar: <ConversationAreaBar />,
    });

const taskPage = definePage({
    type: 'task',
    title: '任务',
    center: conversation(),
    // 三块附件：详情（左）/ 资产（右）/ 诊断（下）
    sides: [
        area('detail', { slot: 'left', title: '任务详情', size: 320, min: 240 }),
        // 右侧 viewset：只放资产（工作流列表 2026-12-06 挪回左栏，见 `task-workflows` 的注释）
        area('assets', { slot: 'right', title: '产出', size: 340, min: 260 }),
        area('diag', { slot: 'bottom', title: '诊断', size: 200, min: 120, initial: 'collapsed' }),
    ],
});

export const projectPage = definePage({
    type: 'project',
    title: '项目',
    center: conversation(),
    sides: [
        area('detail', { slot: 'left', title: '项目信息', size: 320, min: 240 }),
        /*
         * 项目页**没有** `assets` 区（2026-12-06）。
         *
         * 它原先存在的唯一理由就是装工作流列表（2026-12-05 项目也能起 run，「没有落点」）；
         * 那个 view 现在住左栏（`task-workflows` 在两个页里都是 `detail`），右侧就空了 ——
         * 一块**没有任何 view 的区域**会渲染成永远的空白列，还会白占宽度。
         * 项目页将来真有「产出」类的东西，再把这块加回来（`AREA_SLOTS` 里那颗开关本来
         * 就允许给「这一页没有」留灰按钮）。
         */
        area('diag', { slot: 'bottom', title: '诊断', size: 200, min: 120, initial: 'collapsed' }),
    ],
});

/**
 * 未知类型的兜底页：只给对话 + 只读信息卡（没有可写的面板）。
 *
 * 为什么值得单独一个模板，而不是「任务页 + 多判一次 type」：判定只有一处（下面
 * `pageFor`），详情区照旧只认 `page.type` —— 否则「哪一页该给可写面板」这件事就有两份
 * 判断（pageFor 一份、DetailArea 一份），迟早对不上。
 */
export const genericPage = definePage({
    type: 'generic',
    title: '房间',
    center: conversation(),
    sides: [
        area('detail', { slot: 'left', title: '房间信息', size: 320, min: 240 }),
        area('diag', { slot: 'bottom', title: '诊断', size: 200, min: 120, initial: 'collapsed' }),
    ],
});

/**
 * 设置页：只有 center，没有四边 —— 它的内容是**按段**换的（模型 / 角色）。
 *
 * 它不由房间派生（`pageFor` 不认识它）—— 但它是**真的页**，地址是 `/settings/<段>`
 * （`registerPage('settings')` + `navigate`，见 `App.tsx` 文件头）。所以：
 *   · 点左边导航里的房间 = 导航到房间地址，设置页自然就退出去了；
 *   · 浏览器后退回得去，链接贴得住，刷新回到设置页而不是跳回对话。
 * 这条区分很重要：设置不属于任何房间，删掉房间也不该把它带走。
 *
 * 段不是新的一套骨架（那会让「模型」和「角色」各一份偏好键），而是**同一个中心区域**
 * 里换内容：段在地址上（`SETTINGS_SECTIONS`），骨架不动。
 */
export const settingsPage = definePage({
    type: SETTINGS_PAGE,
    title: '设置',
    center: area('settings', { slot: 'center', title: '设置', size: 'fr', min: 480 }),
});

/**
 * 「所有房间」页（2026-11-29）：四颗 room 状态计数的**第三级**。
 *
 * 为什么是真 page 而不是 Sheet：判据是可寻址 / 可刷新 / 可开第二个（见 `status.ts` 头注）。
 * 单区域页 —— 它只回答一件事「哪些房间在等你 / 出错 / 在跑 / 有未读，各有什么动作」。
 */
export const statusPage = definePage({
    type: STATUS_PAGE,
    title: '所有房间',
    center: area('rooms', { slot: 'center', title: '所有房间', size: 'fr', min: 480 }),
});

/**
 * 「用量花费」页（##49）：单区域 —— 它只回答一件事「钱花在哪、多少」。
 *
 * 与 `diy2 usage summary` 同一份数（都读 `turn_settlements.cost`）；这里不做二次计算。
 */
export const usagePage = definePage({
    type: USAGE_PAGE,
    title: '用量花费',
    center: area('usage', { slot: 'center', title: '用量花费', size: 'fr', min: 480 }),
});

/**
 * 「工作流」页（2026-12-02）：独立路由 `/workflow/:id`，盒流形态。
 *
 * 用户定的方向：不塞进任务房 —— 工作流有自己的页面（可寻址、可刷新、可开第二个），
 * 任务房只留入口。单区域页：主内容就是盒流 + 单元列表 + 执行记录。
 */
export const workflowPage = definePage({
    type: WORKFLOW_PAGE,
    title: '工作流',
    // 区域标题栏右端放运行控制（状态 / 暂停 / 继续 / 停止 / 配置）—— 2026-12-03 用户：
    // 「这些都挪到 view 标题栏里，现在太占地方了」。图与对话是两个 view（见 wbViews），
    // 共享这条栏：运行控制是 run 级的，在哪一屏都该点得到。
    // 新版工作流页自带阶段条与动作（FlowPage），区域标题栏不再挂运行控制
    center: area('workflow', { slot: 'center', title: '工作流', size: 'fr', min: 640 }),
});

/**
 * 房间类型 → 页模板。**唯一一处**这个判断，别在别处再抄一份。
 *
 * `Room.type` 是开放字符串（见 agent/protocol 的 Room），所以必须有兜底：只认
 * `task` / `project`，其余一律 generic。
 */
/**
 * 「工作流定义」页（2026-12-06，u154/u155）：独立路由 `/spec[/<id>]`。
 *
 * 为什么单独一页而不是塞进工作流 run 页：spec 是**定义**、run 是**实例**；
 * 看定义不该先进某条 run 再找入口。可寻址、可刷新回来、可开第二个（对照两份 spec）。
 */
export const specPage = definePage({
    type: SPEC_PAGE,
    title: '工作流定义',
    center: area('spec', { slot: 'center', title: '工作流定义', size: 'fr', min: 640 }),
});

/**
 * 房间类型 → 页模板。**唯一一处**这个判断，别在别处再抄一份。
 *
 * `Room.type` 是开放字符串（见 agent/protocol 的 Room），所以必须有兜底：只认
 * `task` / `project`，其余一律 generic。
 */
export function pageFor(type: string): PageDef {
    if (type === 'task') return taskPage;
    if (type === 'project') return projectPage;
    return genericPage;
}

// ── 视图 ────────────────────────────────────────────────────────────────────────

/**
 * 对话：只留主区。导航 / 详情 / 资产各归自己的区域 —— 一个布局只该有一个真源。
 *
 * 房间头模型胶囊 /「机器人」按钮点开的是二级配置面板（实体聊天包内），面板最后一步
 * 「全部设置 →」需要一个「去机器人页」的动作：实体聊天包不认识设置页的地址，
 * 所以由宿主（这一层）给 —— 这也让 `entity-chat` 保持「不知道自己被装在哪」。
 *
 * 深链带**房间类型**（`/settings/bots/task`）：从任务房间的面板点进去就落在那类机器人上，
 * 项目房间落 `project`，其余类型由 `botsAddressOf` 回落整表。
 */
function ChatBody() {
    const room = useSelectedRoom();
    const api = useWb();
    // 正文里的 `[标题](unit:ID)` 点开时跳到那条需求的详情 tab（2026-12-01：方案 B 的导航那半）。
    // 注册在校外层 → 换房间不用重注册，opener 只认 id。
    React.useEffect(() => {
        setUnitRefOpener((unitId) => {
            if (room === undefined) return;
            api.openView({
                kind: 'unit-detail',
                title: `需求 ${unitId}`,
                area: 'conversation',
                params: { roomId: room.id, unitId },
                replaceKind: true,
            });
        });
        return () => setUnitRefOpener(undefined);
    }, [api, room]);
    return (
        <div className="wb-chat">
            <EntityChatApp
                sidebar={false}
                taskPanel={false}
                bar="host"
                onManageRoles={() => navigate(botsAddressOf(room?.type ?? ''))}
            />
        </div>
    );
}

/**
 * 设置页的内容：按地址第二段换（`/settings/model` ↔ `/settings/bots`）。
 *
 * 段在**地址**上而不是组件状态里：切段 = 导航，于是后退 / 刷新 / 贴链接全都不用额外写。
 * 顶上那排是段的入口（两个 tab），不是新壳 —— 骨架仍然是设置页那一个中心区域。
 */
function SettingsBody() {
    const address = useAddress();
    const section = sectionOf(address.id);
    return (
        <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
            <div className="flex items-center gap-1 border-b border-border px-3 py-1.5 text-xs">
                {/* 只列这一构建里真有内容的段（生产包没有 `dev`，见 visibleSettingsSections） */}
                {visibleSettingsSections().map((id) => {
                    const item = SETTINGS_SECTIONS[id];
                    return (
                        <button
                            key={item.id}
                            type="button"
                            onClick={() => navigate(addressOf(SETTINGS_PAGE, item.id))}
                            className={`rounded-md px-2 py-1 ${
                                section === item.id ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/60'
                            }`}
                        >
                            {item.label}
                        </button>
                    );
                })}
            </div>
            <div className="min-h-0 flex-1">
                {section === 'bots' ? (
                    // `key` 按地址重置：从任务房间（`bots:task`）切到项目房间（`bots:project`）
                    // 时组件类型不变、state 会留下 —— 不加 key 就会「进了 project 还选着 task 的机器人」。
                    // 同一地址（用户自己在左栏点选）不重挂载，选中不被地址抢回去。
                    <BotProfilesView key={address.id} initialType={botTypeOf(address.id)} />
                ) : section === 'dev' ? (
                    // 故障注入（2026-12-06）：造模型请求的故障，验重试与「重试中」那一行。
                    // 只在 dev 构建可达（tab 栏由 visibleSettingsSections 过滤；生产实例连 RPC 都没绑）
                    <ChaosPanel />
                ) : (
                    <ModelConfigView />
                )}
            </div>
        </div>
    );
}

/**
 * 任务详情。TaskPanel 自带 `w-[340px]`，在区域里换成 100%（见 workbench.css 的 `.wb-fill`）：
 * 固定宽度 + 区域固定宽度是两套真源，窄了溢出、宽了留白。
 *
 * **不传 `onClose`**：面板右上角自带一个 X，与区域的折叠按钮位置重叠且动作相同
 * （都是把这块收起来）。收起归布局管，内容不再自带第二个入口。
 */
function TaskDetail({ room }: { room: Room }) {
    return (
        <div className="wb-fill">
            <TaskPanel room={room} />
        </div>
    );
}

/**
 * 目标：需求账本树（缩进列表），带一个「看源码」开关切到模型读到的 YAML 原文。
 *
 * 为什么树和源码在同一个视图里而不是两个 tab（2026-11-25 用户裁）：它们是同一份数据的
 * 两种读法 —— 一个是扫一眼，一个是核对模型输入。两个 tab 会让人以为有两份东西。
 */
function UnitsBody() {
    const api = useWb();
    const room = useSelectedRoom();
    if (!room) return <Empty>没有选中房间</Empty>;
    return (
        <div className="wb-fill">
            {/* 点一条需求 = 在**对话旁**开一个 tab（`conversation` 区域）：需求详情是与对话
                平行的内容，不该挤在左侧窄栏里，也不该让左栏在列表 / 详情之间来回切 */}
            <UnitBoardView
                room={room}
                onOpenUnit={(unitId, title) =>
                    api.openView({
                        kind: 'unit-detail',
                        title: title.length > 14 ? `${title.slice(0, 14)}…` : title,
                        area: 'conversation',
                        params: { roomId: room.id, unitId },
                        // 每次替换掉当前那条：详情是「看的那一条在变」，不是并排比较
                        replaceKind: true,
                    })
                }
            />
        </div>
    );
}

/** 房间信息（项目页 / 未知类型页共用）：id / type / data 长什么样 —— 只读 */
function InfoCard({ room }: { room: Room }) {
    const data = Object.entries(room.data ?? {});
    return (
        <div className="wb-info">
            <dl>
                <dt>id</dt>
                <dd>{room.id}</dd>
                <dt>type</dt>
                <dd>{room.type}</dd>
            </dl>
            <div className="wb-info-title">data</div>
            {data.length === 0 ? (
                <div className="wb-empty">（空）</div>
            ) : (
                <dl>
                    {data.map(([key, value]) => (
                        <div key={key} className="wb-info-row">
                            <dt>{key}</dt>
                            <dd>{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
                        </div>
                    ))}
                </dl>
            )}
        </div>
    );
}

/**
 * 详情区：任务页给真任务面板，其它页给只读信息卡。
 *
 * 判据用 `page.type`（页模板）而不是 `room.type` —— 页模板是 `pageFor` 算出来的，
 * 同一个房间将来可能被别的东西覆盖成另一页；两处各判一次迟早对不上。未知类型
 * 落到 generic 页，自然拿到信息卡，不会拿到一个会写数据的任务面板。
 */
function DetailArea() {
    const api = useWb();
    const room = useSelectedRoom();
    if (!room) return <Empty>没有选中房间</Empty>;
    return api.page.type === 'task' ? <TaskDetail room={room} /> : <InfoCard room={room} />;
}

/**
 * 会话资产（**预留**）。
 *
 * agent 侧还没有「资产」这一层（工具产出全在会话流水里），所以现在只有空态。
 * 位置先定下来，等有了产出协议（写哪、怎么列）再填内容 —— 省得以后又挪一次骨架。
 */
function AssetsArea() {
    return (
        <div className="wb-info">
            <div className="wb-info-title">会话资产</div>
            <div className="wb-empty">（暂无）</div>
            <p className="wb-hint">
                这一栏留给<b>会话生成的资产文件</b>：代码片段、报告、截图、导出件… 数据源还没接 （agent
                侧尚无「资产」协议），位置先定。
            </p>
        </div>
    );
}

/** 诊断：这一页是谁、区域怎么开、偏好在哪 —— 排错时第一眼要看的东西 */
function DiagArea() {
    const api = useWb();
    const room = useSelectedRoom();
    return (
        <div className="wb-info">
            <dl className="wb-kv">
                <dt>页类型</dt>
                <dd>{api.page.type}</dd>
                <dt>房间</dt>
                <dd>{room?.id ?? '—'}</dd>
                <dt>偏好键</dt>
                <dd>
                    <code>workbench:{api.page.type}</code>
                </dd>
                <dt>骨架</dt>
                <dd>5 个固定槽位（center + 四边），见 src/workbench/pages.tsx</dd>
            </dl>
            <div className="wb-info-title">区域（概念 id @ 槽位）</div>
            <dl className="wb-kv">
                {api.page.areas.map((def) => (
                    <div key={def.id} className="wb-info-row">
                        <dt>
                            <code>{def.id}</code>
                            {def.slot === 'center' ? ' · 主区域' : ''}
                        </dt>
                        <dd>{def.slot}</dd>
                    </div>
                ))}
            </dl>
            <p className="wb-dim">
                区域的开合、形态、选中的 tab、拖过的尺寸存在上面那个键里；<b>位置</b>不在 —— 骨架在模板里写死。
            </p>
        </div>
    );
}

/** 说明：为什么骨架是固定的（这是模型本身，不是「还没做」） */
function GuideArea() {
    return (
        <div className="wb-info">
            <div className="wb-info-title">这套工作台的规则</div>
            <ul className="wb-rules">
                <li>
                    <b>骨架固定 5 个槽位</b>：center + 上下左右。不能拖换位置、不能分、不能浮动。
                    尺寸只能沿着槽位边界拖（双击复位）。
                </li>
                <li>
                    <b>center 就是主区域</b>：每页必备、永远展开、不参与收起 —— 收起它等于把这一页收没了。
                    四边放的都是它的附件。
                </li>
                <li>
                    <b>区域的身份是概念 id，不是方位</b>：插 view / 接插件一律按 id（<code>detail</code>、
                    <code>assets</code>…），不按 <code>left</code> 这样的位置 —— 位置会变，概念不会。
                </li>
                <li>
                    <b>视图不可关闭、不可搬</b>：它声明自己在哪个区域的哪，就只在那儿。
                </li>
                <li>
                    <b>只有四边能收起，两种表现方式</b>：标题栏两端放区域图标（收起 = 不占位，空间给 center）；
                    也可以换成「折叠成一条」—— 区域自己收成竖条 / 横条，位置还在。
                </li>
                <li>
                    <b>区域里多个视图时，摆法可配</b>：标签页 / 折叠 / 格子，只换摊开方式，不动骨架。
                </li>
            </ul>
            <p className="wb-dim">每个区域都有头（单击收起 / 双击最大化）；单个视图的区域不给形态菜单。</p>
        </div>
    );
}

function Empty({ children }: { children: string }) {
    return <div className="wb-empty">{children}</div>;
}

/**
 * 运行时打开的视图（用户 2026-11-27：点左边需求 → 在对话旁开一个 tab 放它的详情）。
 *
 * 为什么必须「运行时」而不是静态 view：详情是**按需求参数化**的，静态 view 只能声明
 * 「我在哪个区域」，没法表达「我在看哪一条」。这里不引入第二种布局机制 —— 只是让
 * 布局层多认一类「可关、带参数」的视图（见 model.ts 的 `OpenedView`）。
 */
export function materializeView(opened: OpenedView, close: () => void): ViewDef {
    if (opened.kind === 'flow-chat') {
        return {
            id: opened.id,
            title: opened.title,
            placement: {},
            close,
            render: () => <FlowChatBody runId={opened.params['runId'] ?? ''} />,
        };
    }
    if (opened.kind === 'unit-detail') {
        return {
            id: opened.id,
            title: opened.title,
            placement: {},
            // **不给关闭按钮**（2026-11-27 用户）：详情会被下一条需求替换掉，
            // 关掉它只会留下一个空 tab，人还得再点一次列表。收起归布局（区域折叠）管。
            render: () => (
                <UnitDetailTab roomId={opened.params['roomId'] ?? ''} unitId={opened.params['unitId'] ?? ''} />
            ),
        };
    }
    // 未知 kind：别把 tab 变成空白 —— 说清「这个视图没实现」，比静默空白好排
    return {
        id: opened.id,
        title: opened.title,
        placement: {},
        close,
        render: () => <Empty>{`这个视图（${opened.kind}）没有实现`}</Empty>,
    };
}

/**
 * 一条工作流的对话（2026-12-06 用户第六条：它只是中间 viewset 的一个 view）。
 *
 * 为什么它与 `TaskWorkflowsView` 分开：那个是**选哪一条**（列表，在左栏），
 * 这个是**看这一条**（会话，在中间）—— 两件事、两个区域，不混在一个组件里。
 *
 * 直接复用 `ShadcnSurface`（工作流页也是这么干的）：run 的房间 id **就是**那个 room 的 id，
 * 不需要再转发一次 `flow.status` 去取 `roomId` —— 少一次往返，也少一个“取不到就空白”的形态。
 */
function FlowChatBody({ runId }: { runId: string }) {
    const rooms = useRooms();
    const room = rooms.find(
        (item) => item.type === 'workflow' && String((item.data as { runId?: string }).runId) === runId,
    );
    if (room === undefined) return <Empty>{`找不到这条工作流（${runId}）`}</Empty>;
    return (
        <div className="wb-chat">
            <ShadcnSurface targetId={room.id} />
        </div>
    );
}

/** 一条需求的详情（独立 tab）：与「目标」页右栏是**同一个组件**，不派生第二份 */
function UnitDetailTab({ roomId, unitId }: { roomId: string; unitId: string }) {
    const api = useWb();
    return (
        <div className="wb-fill">
            {/* 小目标点开 = 同一条路径（`replaceKind`：详情是「看的那一条在变」，不并排比较） */}
            <UnitNeedDetail
                roomId={roomId}
                unitId={unitId}
                onOpenUnit={(next, title) =>
                    api.openView({
                        kind: 'unit-detail',
                        title: title.length > 14 ? `${title.slice(0, 14)}…` : title,
                        area: 'conversation',
                        params: { roomId, unitId: next },
                        replaceKind: true,
                    })
                }
            />
        </div>
    );
}

/**
 * 产物：整个任务的产物清单（2026-11-30 用户裁：单独一页，默认列表，可切按归属/种类/路径/卡片）。
 *
 * 为什么不能只挂在需求详情里：一条 lab 地址要「目标 → 某条需求 → 产物块」三次点击才看得到，
 * 而它往往是**整个任务共用**的东西 —— 层级太低等于找不到。
 */
function ArtifactsBody() {
    const room = useSelectedRoom();
    if (!room) return <Empty>没有选中房间</Empty>;
    return (
        <div className="wb-fill">
            <ArtifactsView room={room} />
        </div>
    );
}

/**
 * 把**地址里的子页**落实成界面状态（2026-12-06 用户第七条：「工作流的 URL 仍然独立，
 * 但需要定位到任务 page 并需要打开并聚焦工作流 view 的对应工作流」）。
 *
 * 这里统一三件事，而且只在**子页变了**时做（不跟着地址里别的字段跑）：
 *   1. 在中间 viewset（`conversation`）里打开一个 `flow-chat` tab（同一条 run 只开一个）；
 *   2. 把它设为该区域当前 tab（“聚焦”就是这个意思）；
 *   3. 左栏切到「工作流」view（入口与内容互相指得上，否则用户看不到列表与选中态）。
 *
 * 反向不做（选一条 run → 改地址）由 `TaskWorkflowsView` 自己调 `navigate`：
 * 地址是真相，它才是那个动作的发起点。
 */
export function useSubPageFocus(api: {
    openView: (spec: {
        kind: string;
        title: string;
        area: string;
        params?: Record<string, string>;
        replaceKind?: boolean;
    }) => void;
    setActive: (areaId: string, viewId: string) => void;
}): void {
    const address = useAddress();
    const rooms = useRooms();
    const runId = address.sub?.page === 'workflow' ? address.sub.id : '';

    /*
     * 三处刻意的写法，都是为了**不引发更新循环**（2026-12-06 实测踩到
     * `Maximum update depth exceeded`）：
     *
     *   1. `api` / `rooms` 走 ref。`usePageWorkbench` 每次渲染给的是新对象、`rooms` 每次
     *      轮询也可能是新数组 —— 一进依赖数组，effect 就跟着它们重跑，而 effect 里又
     *      `openView` + `setActive`（改布局状态 → 重渲染）→ 死循环。
     *   2. 依赖只有 `runId` 这个**字符串**：子页变了才做一次，别的一概不重做。
     *   3. 已经开过的 run 记住（`done.current`）：同一地址从别处再进来（例如 popstate
     *      回到这一页）不该再 openView 一次 —— 那会重置那个 tab 的滚动与参数。
     */
    const apiRef = React.useRef(api);
    apiRef.current = api;
    const roomsRef = React.useRef(rooms);
    roomsRef.current = rooms;
    const done = React.useRef<string>('');

    React.useEffect(() => {
        if (runId === '') {
            done.current = '';
            return;
        }
        if (done.current === runId) return;
        done.current = runId;
        const list = roomsRef.current;
        const room = list.find(
            (item) => item.type === 'workflow' && String((item.data as { runId?: string }).runId) === runId,
        );
        const title = room === undefined ? runId : roomTitle(room);
        const short = title.length > 12 ? `${title.slice(0, 12)}…` : title;
        const id = `flow-chat:${runId}`;
        apiRef.current.openView({ kind: 'flow-chat', title: short, area: 'conversation', params: { runId } });
        // `openView` 已经会切过去，但地址拉动这条路径可能发生在首屏（区域还没占位）——
        // 再明确设一次，代价是一次 setState，好处是刷新 / 贴链接一定能落在那个 tab 上
        apiRef.current.setActive('conversation', id);
        // 左栏切到工作流列表：否则中间在放工作流对话、左边还停在「目标」，两边对不上
        apiRef.current.setActive('detail', 'task-workflows');
    }, [runId]);
}

export const wbViews = [
    defineView({
        id: 'units',
        title: '目标',
        placement: { task: { area: 'detail' } },
        render: () => <UnitsBody />,
    }),
    defineView({
        id: 'detail',
        title: '详情',
        placement: {
            task: { area: 'detail' },
            project: { area: 'detail' },
            generic: { area: 'detail' },
        },
        render: () => <DetailArea />,
    }),
    // 工作流页（2026-12-04 第三轮简化）：单单元 + 阶段序列，一屏搞定 ——
    // 阶段条 + 需求文档/验收清单 + 对话（FlowPage）。旧的图/对话两个 view 随旧模型一起下线。
    defineView({
        id: 'flow',
        title: '流程',
        placement: { workflow: { area: 'workflow' } },
        render: () => <FlowPage />,
    }),
    // 任务左栏的「工作流」：这个任务跑过的 run 卡片（点一张 → 宿主的子 URL + 中间对话 tab）
    // 任务左栏的「Bot」：这个任务相关的 bot（助手 + 工作流步骤 bot）与它们的模型
    // （2026-12-04 用户：bot 列表是新东西，列到左栏；组件复用会话面的头像与模型 chip）
    defineView({
        id: 'task-bots',
        title: 'Bot',
        placement: { task: { area: 'detail' } },
        render: () => <TaskBotsView />,
    }),
    // 工作流列表：任务与项目**共用同一个组件** —— 两边回答的是同一个问题
    //（「这个容器跑过哪些 run、各自到哪了」），差别只在传下去的容器 id。
    //
    // 位置（2026-12-06 用户第五、六条）：**左栏**（与「目标 / 详情 / Bot」同居）。
    //
    // 这条要求改过一次方向，改回来是有原因的：12-05 曾把它挪到右侧（理由是「左栏回答容器是什么、
    // 右侧回答它跑出过什么」），但工作流**对话**要开在中间、而入口（列表）必须就在旁边 ——
    // 左右各一边时，点一条 run 得横跨整页才能看到结果，而且右侧那一列同时还要放资产。
    // 现在两件都在左手边：列表在左栏选，对话在中间看。
    // 项目页以前完全没有这个入口，项目发起的 run 除了一条地址就再也找不回来（用户：「没有落点」）。
    defineView({
        id: 'task-workflows',
        title: '工作流',
        placement: {
            task: { area: 'detail' },
            project: { area: 'detail' },
        },
        render: () => <TaskWorkflowsView />,
    }),
    defineView({
        id: 'chat',
        title: '对话',
        placement: {
            task: { area: 'conversation' },
            project: { area: 'conversation' },
            generic: { area: 'conversation' },
        },
        render: () => <ChatBody />,
    }),
    // 产物与对话并列（2026-11-30 用户：「产物卡 tab 挪到聊天 tab 里」）：
    // 它是「这一轮产出了什么」的旁注，和对话一起看；放左侧详情列会让人以为它是账本的一部分。
    // 排在 chat 之后：对话仍是打开房间时选中的那个。
    defineView({
        id: 'artifacts',
        title: '产物',
        placement: {
            task: { area: 'conversation' },
            project: { area: 'conversation' },
        },
        render: () => <ArtifactsBody />,
    }),
    defineView({
        id: 'assets',
        title: '资产',
        placement: { task: { area: 'assets' } },
        render: () => <AssetsArea />,
    }),
    defineView({
        id: 'diag',
        title: '诊断',
        placement: {
            task: { area: 'diag' },
            project: { area: 'diag' },
            generic: { area: 'diag' },
        },
        render: () => <DiagArea />,
    }),
    // 设置页（写面在 entity-chat 的 `modelConfig` / `roles`，页面本体的观感照 demo）。
    // 中心区域里按地址第二段换内容 —— 见 `SettingsBody`。
    defineView({
        id: 'settings',
        title: '设置',
        placement: { [SETTINGS_PAGE]: { area: 'settings' } },
        render: () => <SettingsBody />,
    }),
    // 「所有房间」：与标题栏四颗同构的四类列表 + 批量动作（取消 ask / 继续 / 已读）
    defineView({
        id: 'rooms',
        title: '所有房间',
        placement: { [STATUS_PAGE]: { area: 'rooms' } },
        render: () => <RoomStatusBoard />,
    }),
    // 用量花费（##49）：合计 + 四维分桶表；数据与 `diy2 usage summary` 同一份数
    defineView({
        id: 'usage',
        title: '用量花费',
        placement: { [USAGE_PAGE]: { area: 'usage' } },
        render: () => <UsageView />,
    }),
    // 工作流定义（2026-12-06 u155）：列出所有 spec，可视化 + 源码两种形式看同一份定义
    defineView({
        id: 'spec',
        title: '工作流定义',
        placement: { [SPEC_PAGE]: { area: 'spec' } },
        render: () => <SpecPage />,
    }),
    defineView({
        id: 'guide',
        title: '规则',
        placement: {
            task: { area: 'diag' },
            project: { area: 'diag' },
            generic: { area: 'diag' },
        },
        render: () => <GuideArea />,
    }),
];
