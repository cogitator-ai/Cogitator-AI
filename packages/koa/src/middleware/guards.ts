import type { Context, Middleware } from 'koa';

/** The middlewares as one, each called with the next of them */
export function chain(middlewares: readonly Middleware[]): Middleware {
  return (ctx, next) => {
    const dispatch = async (at: number): Promise<void> => {
      const middleware = middlewares[at];
      if (middleware) await middleware(ctx, () => dispatch(at + 1));
      else await next();
    };
    return dispatch(0);
  };
}

/**
 * `middleware`, skipped when it already ran for the request. The guards of the API stand both on
 * the router and on each of its routes: `@koa/router` before 15.7.2 can match a route and skip the
 * middleware of `router.use()`, for a mount path in another case for one, and a route must not be
 * served without its authentication.
 */
export function oncePerRequest(middleware: Middleware): Middleware {
  const seen = new WeakSet<Context>();
  return (ctx, next) => {
    if (seen.has(ctx)) return next();
    seen.add(ctx);
    return middleware(ctx, next);
  };
}
