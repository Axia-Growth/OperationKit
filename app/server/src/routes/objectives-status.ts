/**
 * PATCH /:id/status — registered on the same /api/objectives router.
 *
 * The handler and the in-process `runStatusChange` live in
 * services/objectives-status-service.ts (obj 902489, audit F25): services call
 * it, and services never import a route module.
 */
import type { Router } from 'express'
import type { AuthRequest } from '../middleware/auth.js'
import { handleStatusPatch } from '../services/objectives-status-service.js'

export function registerObjectiveStatusRoutes(router: Router): void {
  router.patch('/:id/status', (req: AuthRequest, res) => handleStatusPatch(req, res))
}
