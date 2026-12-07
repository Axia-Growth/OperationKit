/**
 * Express 4 does not catch a promise an `async` route handler rejects: the error
 * becomes an unhandled rejection and the client's socket hangs until it times
 * out (F10, obj 902474 — audit 2026-12-06 §2.2 #8). Wrap such a handler:
 *
 *   router.get('/x', requireAuth, asyncHandler(async (req: AuthRequest, res) => { … }))
 *
 * A rejection is logged and answered with a plain JSON 500 (no stack, no error
 * text reaches the client). If the handler already started the response, the
 * error goes to `next(err)`, where Express closes the connection.
 */
import type { NextFunction, Request, Response } from 'express'

export function asyncHandler<Req extends Request = Request, Res extends Response = Response>(
  fn: (req: Req, res: Res, next: NextFunction) => unknown,
): (req: Req, res: Res, next: NextFunction) => void {
  return (req, res, next) => {
    let pending: unknown
    try {
      pending = fn(req, res, next)
    } catch (err) {
      onRouteError(err, req, res, next)
      return
    }
    Promise.resolve(pending).catch(err => onRouteError(err, req, res, next))
  }
}

function onRouteError(err: unknown, req: Request, res: Response, next: NextFunction): void {
  console.error('[route] %s %s failed:', req.method, req.originalUrl.split('?')[0], err)
  if (res.headersSent) {
    next(err)
    return
  }
  res.status(500).json({ error: 'Internal server error' })
}
