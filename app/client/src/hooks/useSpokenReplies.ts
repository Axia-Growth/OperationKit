import { useCallback, useEffect, useRef, useState } from 'react'
import { canSpeak, replyToSpeak, speakableText, type SpeakableMessage } from '../lib/voice'

/* Spoken replies (obj 901870, phase 2 first slice). With "Read replies aloud"
   on, each NEW bot answer in the open conversation is read with the device's
   own voice (speechSynthesis). History is never read: the starting point is the
   newest message when the switch is turned on or the conversation changes.
   `silence()` stops it at once; the composer calls it when the person taps the
   mic (barge-in) or sends. The switch is remembered on this device. */

export const SPEAK_REPLIES_KEY = 'cc.agentChat.speakReplies'

function readSwitch(): boolean {
  try {
    return localStorage.getItem(SPEAK_REPLIES_KEY) === '1'
  } catch {
    return false
  }
}

export interface SpokenReplies {
  supported: boolean
  on: boolean
  speaking: boolean
  setOn: (on: boolean) => void
  silence: () => void
}

export function useSpokenReplies(messages: readonly SpeakableMessage[] | undefined, laneKey: string): SpokenReplies {
  const supported = canSpeak()
  const [on, setOnState] = useState(() => supported && readSwitch())
  const [speaking, setSpeaking] = useState(false)
  const newest = messages?.length ? messages[messages.length - 1].id : 0
  // The newest id already accounted for; null until this conversation's messages arrive.
  const seen = useRef<number | null>(null)
  const seenLane = useRef(laneKey)

  const silence = useCallback(() => {
    if (!supported) return
    window.speechSynthesis.cancel()
    setSpeaking(false)
  }, [supported])

  const setOn = useCallback((next: boolean) => {
    if (!supported) return
    try {
      localStorage.setItem(SPEAK_REPLIES_KEY, next ? '1' : '0')
    } catch { /* private mode: the switch lasts for this page only */ }
    seen.current = newest
    if (!next) silence()
    setOnState(next)
  }, [supported, newest, silence])

  useEffect(() => {
    if (seenLane.current !== laneKey) {
      seenLane.current = laneKey
      seen.current = null
      silence()
    }
    if (!messages) return
    if (seen.current === null) {
      seen.current = newest
      return
    }
    const after = seen.current
    seen.current = Math.max(after, newest)
    if (!on || !supported) return
    const reply = replyToSpeak(messages, after)
    if (!reply) return
    const words = speakableText(reply.content)
    if (!words) return
    const u = new SpeechSynthesisUtterance(words)
    if (typeof navigator !== 'undefined' && navigator.language) u.lang = navigator.language
    u.onend = () => setSpeaking(false)
    u.onerror = () => setSpeaking(false)
    window.speechSynthesis.cancel()
    window.speechSynthesis.speak(u)
    setSpeaking(true)
  }, [messages, newest, on, supported, laneKey, silence])

  // Nothing keeps talking after the chat is closed.
  useEffect(() => () => { if (canSpeak()) window.speechSynthesis.cancel() }, [])

  return { supported, on, speaking, setOn, silence }
}
