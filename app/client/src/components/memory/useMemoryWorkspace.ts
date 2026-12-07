import { useEffect, useState } from 'react'
import { useWorkspaces } from '../../hooks/useWorkspaces'
import { lastGraphWorkspace, rememberGraphWorkspace } from '../../lib/kbContextData'

/**
 * The ONE workspace the Memory views (graph, access, notes list) show
 * (obj 902314; was inside KnowledgeGraphPane, obj 900674 / 900867).
 * The board's selection wins when it names one workspace. Otherwise start on
 * the workspace shown last — its graph is cached and can be drawn before the
 * workspace list arrives — and fall back to the first one this person has once
 * the list says that one is gone. `picker` = the person may switch here.
 */
export function useMemoryWorkspace(workspace: string): {
  ws: string
  setWs: (ws: string) => void
  slugs: string[]
  labelOf: (slug: string) => string
  picker: boolean
} {
  const { slugs, labelOf } = useWorkspaces()
  const [ws, setWs] = useState(() => (workspace && workspace !== 'all' ? workspace : lastGraphWorkspace()))

  useEffect(() => {
    if (workspace && workspace !== 'all') setWs(workspace)
    else if ((!ws || !slugs.includes(ws)) && slugs.length) setWs(slugs[0])
  }, [workspace, slugs, ws])

  useEffect(() => { if (ws) rememberGraphWorkspace(ws) }, [ws])

  return { ws, setWs, slugs, labelOf, picker: slugs.length > 1 && workspace === 'all' }
}
