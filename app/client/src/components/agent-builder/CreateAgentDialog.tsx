import { useNavigate } from 'react-router-dom'
import { Modal } from '../ui'
import { AgentForm } from './AgentForm'

/* Create an agent from a form (L-27 B4, obj 902853). Opens from the Agents
   page guide and from New agent in the chat sidebar (`/agents?new=1`). After
   the save the new agent's drawer opens on "What it can reach", so the person
   sees at once what it still needs. Admins only: the server refuses everyone
   else, and the form says so in plain words. */

/** The link that opens this dialog. */
export const NEW_AGENT_FORM_ROUTE = '/agents?new=1'

/** An agent's drawer, on one of its tabs. */
export const agentDrawerRoute = (slug: string, section = 'profile') =>
  `/chat/${encodeURIComponent(slug)}?view=setup&section=${section}`

export function CreateAgentDialog({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate()
  return (
    <Modal open onClose={onClose} labelledBy="create-agent-dialog-title" size="lg" panelClassName="w-full">
      <div className="max-h-[85dvh] overflow-y-auto p-4 sm:p-5" data-testid="create-agent-dialog">
        <h2 id="create-agent-dialog-title" className="font-display text-lg font-semibold tracking-tight text-fg-0">New agent</h2>
        <p className="mb-4 mt-1 text-sm leading-relaxed text-fg-2">
          Fill in who the agent is and how it should work. You can change everything later.
        </p>
        <AgentForm mode="create" onCancel={onClose} onSaved={r => navigate(agentDrawerRoute(r.slug, 'reach'))} />
      </div>
    </Modal>
  )
}
