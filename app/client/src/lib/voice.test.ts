import { describe, it, expect } from 'vitest'
import { appendDictation, canSpeak, dictationErrorMessage, readRecognition, recognitionCtor, replyToSpeak, speakableText } from './voice'

/* obj 901870: the pure rules behind dictation and spoken replies. */

describe('recognitionCtor / canSpeak', () => {
  it('finds the standard or the webkit-prefixed recogniser, else null', () => {
    class A {}
    class B {}
    expect(recognitionCtor({ SpeechRecognition: A })).toBe(A)
    expect(recognitionCtor({ webkitSpeechRecognition: B })).toBe(B)
    expect(recognitionCtor({})).toBeNull()
    expect(recognitionCtor(undefined)).toBeNull()
  })
  it('needs both speechSynthesis and the utterance class to speak', () => {
    expect(canSpeak({ speechSynthesis: {}, SpeechSynthesisUtterance: class {} })).toBe(true)
    expect(canSpeak({ speechSynthesis: {} })).toBe(false)
    expect(canSpeak({})).toBe(false)
  })
})

describe('appendDictation', () => {
  it('starts a message with a capital and joins later phrases with one space', () => {
    expect(appendDictation('', 'hello there')).toBe('Hello there')
    expect(appendDictation('Hello there', 'how are you')).toBe('Hello there how are you')
    expect(appendDictation('Hello there. ', 'next one')).toBe('Hello there. Next one')
    expect(appendDictation('Done?', 'yes')).toBe('Done? Yes')
    expect(appendDictation('typed ', '  spoken   words ')).toBe('typed spoken words')
  })
  it('ignores an empty phrase', () => {
    expect(appendDictation('keep', '   ')).toBe('keep')
  })
})

describe('readRecognition', () => {
  it('splits final and interim words from the result index on', () => {
    const res = (t: string, isFinal: boolean) => ({ 0: { transcript: t }, isFinal })
    expect(readRecognition({ resultIndex: 1, results: [res('old', true), res('new words', true), res(' still', false)] })).toEqual({ final: 'new words', interim: 'still' })
  })
})

describe('dictationErrorMessage', () => {
  it('says nothing for a stop or silence, and a plain line otherwise', () => {
    expect(dictationErrorMessage('aborted')).toBeNull()
    expect(dictationErrorMessage('no-speech')).toBeNull()
    expect(dictationErrorMessage('not-allowed')).toMatch(/microphone is blocked/)
    expect(dictationErrorMessage('service-not-allowed')).toMatch(/iPhone/)
    expect(dictationErrorMessage('something-new')).toMatch(/Tap the mic/)
  })
})

describe('speakableText', () => {
  it('reads words, not markdown, code or link addresses', () => {
    expect(speakableText('## Status\n- **PR 12** is `open`\n- see [the card](https://x.test/o/1)\n\n```\nnpm test\n```\nDone: https://x.test/a')).toBe(
      'Status PR 12 is open see the card (code on screen) Done: a link',
    )
  })
  it('keeps snake_case names intact', () => {
    expect(speakableText('Use dev_merge_pr next')).toBe('Use dev_merge_pr next')
  })
  it('cuts a long reply at a sentence end and says the rest is on screen', () => {
    const long = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} is here.`).join(' ')
    const out = speakableText(long, 200)
    expect(out.length).toBeLessThan(240)
    expect(out).toMatch(/here\. The rest is on screen\.$/)
  })
})

describe('replyToSpeak', () => {
  const m = (id: number, role: string, content = 'x') => ({ id, role, content })
  it('returns the newest bot answer newer than the mark, or null', () => {
    expect(replyToSpeak([m(1, 'user'), m(2, 'assistant', 'old')], 2)).toBeNull()
    expect(replyToSpeak([m(1, 'user'), m(2, 'assistant', 'old'), m(3, 'user'), m(4, 'tool'), m(5, 'assistant', 'new'), m(6, 'tool')], 2)?.content).toBe('new')
    expect(replyToSpeak([m(3, 'user'), m(4, 'assistant', '  ')], 2)).toBeNull()
  })
})
