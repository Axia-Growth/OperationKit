import { describe, it, expect } from 'vitest'
import http from 'http'
import { attachmentDisposition } from './content-disposition.js'

// obj 903015: GET /api/agent-chat/attachments/:id threw
// TypeError [ERR_INVALID_CHAR] for a filename with non-ASCII characters.
describe('attachmentDisposition', () => {
  it('keeps a plain ASCII name readable in filename=', () => {
    expect(attachmentDisposition('attachment', 'report.pdf')).toBe(`attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`)
  })

  it('a narrow no-break space or accented letters give a legal header value', () => {
    for (const name of ['Screenshot 2026-12-15 at 10.41\u202FAM.png', 'café résumé.pdf', '日本語.txt', 'a"b\\c\r\n.md']) {
      const v = attachmentDisposition('inline', name)
      expect(() => http.validateHeaderValue('Content-Disposition', v)).not.toThrow()
      expect(/^[\x20-\x7e]*$/.test(v)).toBe(true)
      const star = v.match(/filename\*=UTF-8''(.*)$/)
      expect(star && decodeURIComponent(star[1])).toBe(name)
    }
    expect(attachmentDisposition('inline', 'café.pdf')).toBe(`inline; filename="caf_.pdf"; filename*=UTF-8''caf%C3%A9.pdf`)
  })

  it('encodes the characters RFC 5987 does not allow raw', () => {
    expect(attachmentDisposition('attachment', "it's (1)*.txt")).toContain(`filename*=UTF-8''it%27s%20%281%29%2A.txt`)
  })

  it('a lone surrogate still gives a legal header (ASCII name only)', () => {
    const v = attachmentDisposition('attachment', 'bad\uD800.txt')
    expect(v).toBe('attachment; filename="bad_.txt"')
    expect(() => http.validateHeaderValue('Content-Disposition', v)).not.toThrow()
  })

  it('the old header text really was refused (regression proof)', () => {
    expect(() => http.validateHeaderValue('Content-Disposition', 'inline; filename="10.41\u202FAM.png"')).toThrow(/Invalid character/)
  })
})
