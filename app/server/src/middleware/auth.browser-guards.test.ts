import { describe, it, expect, vi } from 'vitest'
import type { Response, NextFunction } from 'express'
import {
  isBrowserPerson,
  isBrowserAdmin,
  requireBrowserPerson,
  requireBrowserAdmin,
  requireAdmin,
  type AuthRequest,
} from './auth.js'

function mkReq(overrides: Partial<AuthRequest> = {}): AuthRequest {
  return {
    user: { id: 1, username: 'admin', role: 'admin', created_at: '' },
    authVia: 'session',
    cookies: { token: 'jwt-cookie' },
    ...overrides,
  } as AuthRequest
}

function mkRes() {
  const status = vi.fn().mockReturnThis()
  const json = vi.fn().mockReturnThis()
  return { res: { status, json } as unknown as Response, status, json }
}

describe('browser person / admin guards (obj 902484)', () => {
  it('accepts human cookie sessions and rejects keys, bearer JWTs, card tokens, and card browsers', () => {
    const adminCookie = mkReq()
    const memberCookie = mkReq({ user: { id: 2, username: 'sam', role: 'member', created_at: '' } })
    expect(isBrowserPerson(adminCookie)).toBe(true)
    expect(isBrowserAdmin(adminCookie)).toBe(true)
    expect(isBrowserPerson(memberCookie)).toBe(true)
    expect(isBrowserAdmin(memberCookie)).toBe(false)

    // Bearer JWT (no cookie)
    expect(isBrowserPerson(mkReq({ cookies: {} }))).toBe(false)
    // Agent key
    expect(isBrowserPerson(mkReq({ agentKey: { id: 1, label: 'bot', workspaces: null, scopes: [], connectors: [] } as unknown as AuthRequest['agentKey'] }))).toBe(false)
    // Session token
    expect(isBrowserPerson(mkReq({ sessionFile: { objectiveId: 1, workspace: 'w', readOnly: true } }))).toBe(false)
    // Card browser (even if cookie/session somehow present)
    expect(isBrowserPerson(mkReq({ cardBrowser: { objectiveId: 1, workspace: 'w', ownOnlyUserId: null } as AuthRequest['cardBrowser'] }))).toBe(false)
    // Non-session authVia
    expect(isBrowserPerson(mkReq({ authVia: 'legacy_api_key' }))).toBe(false)
    expect(isBrowserPerson(mkReq({ authVia: 'card_browser' }))).toBe(false)
    // Missing user
    expect(isBrowserPerson(mkReq({ user: undefined }))).toBe(false)
  })

  it('requireBrowserPerson and requireBrowserAdmin work as direct or configured middleware', () => {
    const next = vi.fn() as unknown as NextFunction
    const { res, status, json } = mkRes()

    requireBrowserAdmin(mkReq(), res, next)
    expect(next).toHaveBeenCalledTimes(1)

    const memberReq = mkReq({ user: { id: 2, username: 'sam', role: 'member', created_at: '' } })
    requireBrowserPerson(memberReq, res, next)
    expect(next).toHaveBeenCalledTimes(2)

    requireBrowserAdmin(memberReq, res, next)
    expect(status).toHaveBeenCalledWith(403)
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: 'admin_browser_only' }))

    const custom = requireBrowserPerson({ error: 'Custom deny', code: 'person_only' })
    const m2 = mkRes()
    custom(mkReq({ cardBrowser: { objectiveId: 1, workspace: 'w', ownOnlyUserId: null } as AuthRequest['cardBrowser'] }), m2.res, next)
    expect(m2.status).toHaveBeenCalledWith(403)
    expect(m2.json).toHaveBeenCalledWith({ error: 'Custom deny', code: 'person_only' })
  })

  it('requireAdmin also rejects cardBrowser sessions as defense in depth', () => {
    const next = vi.fn() as unknown as NextFunction
    const { res, status } = mkRes()
    requireAdmin(
      mkReq({ cardBrowser: { objectiveId: 1, workspace: 'w', ownOnlyUserId: null } as AuthRequest['cardBrowser'] }),
      res,
      next,
    )
    expect(status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })
})
