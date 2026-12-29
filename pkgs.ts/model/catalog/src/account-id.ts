// account-id.ts — 模型账号的稳定身份（B1：model.yaml 账号条目里的 `account_id`）。
//
// 为什么不是 apiKey hash（B2）：换 key 就换身份，历史账跟着断；配置里也不该留 key 指纹。
// 为什么不内嵌 model_key（B2）：model_key 是 `account@provider/model` 展示快照，改名就换文本。
//
// 规则：独立随机生成，写进 model.yaml 账号条目 ——
//   · 改名 / 换 key / 同 provider 加第二个账号：id 不变；
//   · 删账号 = 退役：历史行保留旧 id，同名重加是新身份（生成新 id，不复用旧的）。
import { randomBytes } from 'node:crypto';

export const ACCOUNT_ID_PREFIX = 'ma_';

const ACCOUNT_ID_RE = /^ma_[0-9a-f]{24}$/;

/** 生成一个新的账号 id（独立随机，永不从 key / 名字 / provider 派生） */
export function newAccountId(): string {
    return `${ACCOUNT_ID_PREFIX}${randomBytes(12).toString('hex')}`;
}

/** 是否本规则生成的形状（用于补缺失 / 判重；不是身份合法性的唯一口径） */
export function isAccountId(value: unknown): value is string {
    return typeof value === 'string' && ACCOUNT_ID_RE.test(value);
}
