/* Dictation and spoken replies in the bot chat (obj 901870).

   Both use what the browser already has, so there is no new vendor, key or
   cost:
   - Dictation: the Web Speech API's SpeechRecognition (Chrome / Edge on
     desktop and Android, Safari 14.5+ on macOS and iOS as
     webkitSpeechRecognition). Firefox has none: the mic button is hidden there,
     and the phone keyboard's own mic key still works in every browser.
   - Spoken replies: speechSynthesis (every current browser; voices are the
     device's own).

   Chrome sends the audio to Google's speech service to transcribe it, Safari to
   Apple's (or on device). That is the browser's own service; nothing goes to
   this server until the person presses Send.

   This file is pure (no React) so the rules can be tested in jsdom. */

/** The slice of SpeechRecognition the chat uses. */
export interface RecognitionResultLike {
  isFinal: boolean
  0: { transcript: string }
}
export interface RecognitionEventLike {
  resultIndex: number
  results: ArrayLike<RecognitionResultLike>
}
export interface RecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((e: RecognitionEventLike) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}
export type RecognitionCtor = new () => RecognitionLike

type SpeechWindow = { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor }

/** The browser's speech recognition constructor, or null when it has none. */
export function recognitionCtor(win: unknown = typeof window === 'undefined' ? undefined : window): RecognitionCtor | null {
  if (!win || typeof win !== 'object') return null
  const w = win as SpeechWindow
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

/** Does this browser read text aloud? */
export function canSpeak(win: unknown = typeof window === 'undefined' ? undefined : window): boolean {
  if (!win || typeof win !== 'object') return false
  const w = win as { speechSynthesis?: unknown; SpeechSynthesisUtterance?: unknown }
  return !!w.speechSynthesis && typeof w.SpeechSynthesisUtterance === 'function'
}

/**
 * Put dictated words into the box after what is already there: one space
 * between, none at the start, nothing doubled. The first letter is capitalised
 * when it starts the message or follows a sentence end.
 */
export function appendDictation(current: string, chunk: string): string {
  const words = chunk.replace(/\s+/g, ' ').trim()
  if (!words) return current
  const startsSentence = !current.trim() || /[.!?]\s*$/.test(current)
  const said = startsSentence ? words.charAt(0).toUpperCase() + words.slice(1) : words
  if (!current) return said
  return /\s$/.test(current) ? current + said : `${current} ${said}`
}

/** Split one recognition event into the finished words and the words still being heard. */
export function readRecognition(e: RecognitionEventLike): { final: string; interim: string } {
  let final = ''
  let interim = ''
  for (let i = e.resultIndex; i < e.results.length; i++) {
    const r = e.results[i]
    const t = r?.[0]?.transcript ?? ''
    if (r.isFinal) final += t
    else interim += t
  }
  return { final: final.trim(), interim: interim.trim() }
}

/**
 * The line the person reads when dictation stops on an error. null = nothing
 * to say (they pressed stop, or the browser ended a silent session).
 */
export function dictationErrorMessage(code: string): string | null {
  switch (code) {
    case 'aborted':
    case 'no-speech':
      return null
    case 'not-allowed':
      return 'The microphone is blocked. Allow it for this site in your browser settings, then tap the mic again.'
    case 'service-not-allowed':
      return 'This browser has dictation switched off. On an iPhone turn on Siri and Dictation in Settings, or use the mic key on your keyboard.'
    case 'audio-capture':
      return 'No microphone was found.'
    case 'network':
      return 'Dictation needs a connection: your browser sends the audio to its own speech service.'
    case 'language-not-supported':
      return 'Dictation does not support your language in this browser.'
    default:
      return 'Dictation stopped. Tap the mic to try again.'
  }
}

/** Longest reply read aloud; the rest stays on screen. */
export const SPEAK_MAX_CHARS = 1200

/**
 * A bot reply as something worth hearing: no code, no link addresses, no
 * markdown symbols. Long replies are cut at a sentence end with a short note.
 */
export function speakableText(markdown: string, max = SPEAK_MAX_CHARS): string {
  let t = String(markdown ?? '')
  t = t.replace(/```[\s\S]*?```/g, ' (code on screen) ')
  t = t.replace(/`([^`]+)`/g, '$1')
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  t = t.replace(/https?:\/\/\S+/g, 'a link')
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  t = t.replace(/^\s*>\s?/gm, '')
  t = t.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
  t = t.replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, '')
  t = t.replace(/\|/g, ', ')
  // Bold, italic and strike-through markers. Not `_`: it would eat snake_case names.
  t = t.replace(/(\*\*|\*|~~)(\S[^]*?\S|\S)\1/g, '$2')
  t = t.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  return `${(end > max / 2 ? cut.slice(0, end + 1) : cut).trim()} The rest is on screen.`
}

export interface SpeakableMessage {
  id: number
  role: string
  content: string
  meta?: { kind?: string } | null
}

/**
 * The reply to read aloud now: the newest bot answer newer than `afterId`, or
 * null. Only the newest, so a reply that lands after a long wait is read once
 * and an old backlog is never read.
 */
export function replyToSpeak(messages: readonly SpeakableMessage[], afterId: number): SpeakableMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.id <= afterId) return null
    if (m.role === 'assistant' && m.content.trim()) return m
  }
  return null
}
