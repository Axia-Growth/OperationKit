import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { registerObjectiveCrudRoutes } from './objectives-crud.js'
import { registerObjectiveStatusRoutes } from './objectives-status.js'
import { registerObjectiveUploadRoutes } from './objectives-uploads.js'
import { registerObjectivePlanningRoutes } from './objectives-planning.js'
import {
  registerObjectiveGoalDraftRoutes,
  registerObjectiveControlRoutes,
} from './objectives-control.js'
import { registerObjectiveOutputRoutes } from './objectives-output.js'
import { registerObjectiveDesignRoutes } from './objectives-design.js'
import { registerObjectiveProgressRoutes } from './objectives-progress.js'
import { registerObjectiveOwnershipRoutes } from './objectives-ownership.js'
import { registerObjectiveRequestReviewRoutes } from './objectives-request-review.js'
import { registerObjectiveSpendRoutes } from './objectives-spend.js'
import { registerObjectiveMergeHoldRoutes } from './objectives-merge-hold.js'

const router = Router()
router.use(requireAuth)

registerObjectiveCrudRoutes(router)
registerObjectiveGoalDraftRoutes(router)
registerObjectiveStatusRoutes(router)
registerObjectiveOwnershipRoutes(router)
registerObjectiveRequestReviewRoutes(router)
registerObjectiveOutputRoutes(router)
registerObjectiveProgressRoutes(router)
registerObjectiveSpendRoutes(router)
registerObjectiveMergeHoldRoutes(router)
registerObjectiveDesignRoutes(router)
registerObjectiveControlRoutes(router)
registerObjectiveUploadRoutes(router)
registerObjectivePlanningRoutes(router)

export default router
