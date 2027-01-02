/**
 * 03-cancel —— 取消传到服务端（**推荐写法**）
 *
 * 跑：`npx tsx pkgs.ts/common/rpc/examples/service/03-cancel/run.ts`
 */
import { z } from 'zod';
import { RpcSchema } from '../../../../src/index';

export const slowRoutes = RpcSchema.group({
  children: {
    slow: RpcSchema.unary({ input: { ms: z.number() }, output: z.string() }),
  },
});
