import { plainScopeName } from '@operationkit/shared'

/**
 * A scope in plain words (obj 904933): "Ask for a secret on a card" instead of
 * `board:secrets_request`. The raw scope stays on hover and in `data-scope`.
 * A scope this build has no name for shows as its raw text, so nothing is hidden.
 */
export function ScopeName({ scope }: { scope: string }) {
  return (
    <span data-scope={scope} title={`Scope: ${scope}`}>
      {plainScopeName(scope)}
    </span>
  )
}
