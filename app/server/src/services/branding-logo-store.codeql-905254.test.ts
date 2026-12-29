import { describe, it, expect } from 'vitest'
import { sanitizeSvg, sniffLogoType } from './branding-logo-store.js'

const sniff = (s: string) => sniffLogoType(Buffer.from(s, 'utf8'))

describe('sniffLogoType on hostile input (codeql 905254, js/redos)', () => {
  it('a file made of comment marks is refused at once, not after exponential backtracking', () => {
    // 4 KB is all the sniffer reads; the old pattern doubled its work per mark.
    const hostile = '<!--' + '--><!--'.repeat(580)
    const t0 = performance.now()
    expect(sniff(hostile)).toBeNull()
    expect(performance.now() - t0).toBeLessThan(500)
  })

  it('ordinary files are recognised exactly as before', () => {
    expect(sniff('<svg xmlns="http://www.w3.org/2000/svg"></svg>')).toBe('svg')
    expect(sniff('\uFEFF  <?xml version="1.0"?>\n<!-- a -->\n<!-- b -->\n<!DOCTYPE svg PUBLIC "x">\n<SVG>')).toBe('svg')
    expect(sniff('<!-- a --> text <!-- b --><svg>')).toBe('svg')
    expect(sniff('<!----><svg\n')).toBe('svg')
    expect(sniff('<!--><svg>')).toBeNull()
    expect(sniff('<!-- a --> text <svg>')).toBeNull()
    expect(sniff('<?xml version="1.0"?><html>')).toBeNull()
    expect(sniff('<!DOCTYPE html><svg>')).toBeNull()
    expect(sniff('<svgx>')).toBeNull()
    expect(sniff('<!-- never closed <svg>')).toBeNull()
  })
})

describe('sanitizeSvg on nested input (codeql 905254, js/incomplete-multi-character-sanitization)', () => {
  it('a script tag split around another script tag does not survive', () => {
    const out = sanitizeSvg('<svg><scr<script>x</script>ipt>alert(1)</scr<script></script>ipt><rect/></svg>')
    expect(out.toLowerCase()).not.toContain('<script')
    expect(out).toContain('<rect/>')
  })

  it('an event handler re-formed by removing another one does not survive', () => {
    const out = sanitizeSvg('<svg o onx=""nload="alert(1)"><rect/></svg>')
    expect(out).not.toMatch(/\son[a-z]+\s*=/i)
    expect(out).toContain('<rect/>')
  })

  it('an ordinary logo comes out exactly as before', () => {
    const clean = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path id="conic" d="M0 0h10v10z" fill="#123"/><use href="#conic"/></svg>'
    expect(sanitizeSvg(clean)).toBe(clean)
    expect(sanitizeSvg('<svg onload="x()" width="4"><script>a()</script><rect onclick=\'b()\' x="1"/><iframe src="x"/></svg>'))
      .toBe('<svg width="4"><rect x="1"/></svg>')
  })
})
