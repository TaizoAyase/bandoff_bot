import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env";
import { alertForeignAccess } from "../notify/admin-alert";

/**
 * 日本以外からのアクセスを管理者に知らせる。viewer を見るため
 * `sessionMiddleware` より後に足すこと。リクエストの処理は止めない。
 */
export const foreignAccessMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  alertForeignAccess(c);
  await next();
};
