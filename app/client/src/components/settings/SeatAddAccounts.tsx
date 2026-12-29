/**
 * "Add a model account" bar at the top of the subscription seat list (obj 904178).
 *
 * A first-time user connected one Claude subscription and never found how to
 * add a second Claude account or an OpenAI (ChatGPT / Codex) account: the only
 * buttons were "Add <engine> seat" inside each engine's section further down,
 * and "Codex" did not read as OpenAI. This bar names each provider in plain
 * words, says in one line why you would add more than one, and opens the SAME
 * add flow the engine section already has (no second way to add a seat).
 */
import { Plus } from 'lucide-react'
import type { SeatKind } from '@operationkit/shared'
import { Button } from '../../components/ui'

export interface AddAccountOption {
  kind: SeatKind
  /** Button text. Names the provider people know, not the engine id. */
  button: string
  /** The plans that work, shown under each engine heading too. */
  plans: string
}

export const ADD_ACCOUNT_OPTIONS: AddAccountOption[] = [
  { kind: 'claude', button: 'Add a Claude account', plans: 'Claude Pro, Max or Team subscription.' },
  { kind: 'codex', button: 'Add an OpenAI (ChatGPT) account', plans: 'ChatGPT Plus, Pro or Team subscription from OpenAI. Cards run on Codex, OpenAI’s coding engine.' },
  { kind: 'grok', button: 'Add a Grok account', plans: 'SuperGrok subscription.' },
  { kind: 'antigravity', button: 'Add a Google AI account', plans: 'Google AI Pro or Ultra subscription. Runs Gemini 4 Neon cards only.' },
]

export const ADD_ACCOUNT_TITLE = 'Add a model account'
export const ADD_ACCOUNT_WHY =
  'You can add as many accounts as you like, of the same provider or different ones. More accounts give cards more room before a usage limit, and a second provider can take over when one is down (see Engine failover below).'

/** Shown in every sign-in step: the browser otherwise signs you in as the account you already added. */
export function secondAccountHint(site: string): string {
  return `Adding another account? Open the link in a private window, or sign out of ${site} first. Otherwise you are signed in again as the account you already added.`
}

export function AddAccountBar({ onAdd, busy }: { onAdd: (kind: SeatKind) => void; busy?: boolean }) {
  return (
    <div className="space-y-3 rounded-lg border border-line bg-surface-1 p-4" role="group" aria-labelledby="seats-add-account" data-testid="seats-add-account">
      <div className="space-y-1">
        <h3 id="seats-add-account" className="font-display text-base font-semibold tracking-tight text-fg-0">{ADD_ACCOUNT_TITLE}</h3>
        <p className="text-sm text-fg-2">{ADD_ACCOUNT_WHY}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {ADD_ACCOUNT_OPTIONS.map(o => (
          <Button
            key={o.kind}
            variant={o.kind === 'claude' ? 'primary' : 'secondary'}
            leftIcon={<Plus className="h-4 w-4" />}
            onClick={() => onAdd(o.kind)}
            disabled={busy}
            data-testid={`seats-add-account-${o.kind}`}
          >
            {o.button}
          </Button>
        ))}
      </div>
    </div>
  )
}
