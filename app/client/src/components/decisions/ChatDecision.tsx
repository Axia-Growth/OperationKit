import { DecisionBriefing, useDecision } from './DecisionBriefing'
import { LoopChip } from '../loop-page/LoopChip'

/**
 * A decision rendered inside the bot chat (obj 901059): loads it by id. A
 * decision on a loop (its own, or its card's) shows the "Loop L-12" chip above
 * it, linking to the loop page (obj 902223, design §9.5).
 */
export function ChatDecision({ id, botName }: { id: number; botName?: string }) {
  const { decision, setDecision, error } = useDecision(id)
  if (error) return <p role="alert" className="text-sm text-danger">Could not load decision #{id}: {error}</p>
  if (!decision) return <p className="text-sm text-fg-3">Loading the decision…</p>
  const briefing = <DecisionBriefing decision={decision} onChange={setDecision} botName={botName} compact />
  if (decision.loop_id == null) return briefing
  return (
    <div className="space-y-1.5">
      <LoopChip id={decision.loop_id} testId="chat-decision-loop-chip" />
      {briefing}
    </div>
  )
}
