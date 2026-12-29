import { renderMarkdown } from '../../lib/markdown'
import { cn } from '../ui'

/**
 * A bot's text shown in FULL on the goal page (the goal under Details, a
 * timeline update): its markdown is rendered, so `**bold**` reads bold instead
 * of showing its markers (obj 904932). Previews in lists never use this; they
 * go through the shared `plainPreview`. `renderMarkdown` escapes HTML first.
 */
export function LoopProse({ text, className, testId }: { text: string; className?: string; testId?: string }) {
  return (
    <div
      data-testid={testId}
      className={cn('min-w-0 break-words [overflow-wrap:anywhere]', className)}
      dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }}
    />
  )
}
