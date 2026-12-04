#!/usr/bin/env node
// card-browser-proof-client.mjs — a dependency-free MCP (streamable HTTP)
// client for scripts/card-browser-container-proof.sh (obj 901742).
//
// It talks to the card-browser container EXACTLY the way the app does: MCP
// over HTTP on the internal network, the Playwright MCP tools. One run = one
// MCP session = one isolated browser context, closed at the end.
//
//   node card-browser-proof-client.mjs <mcp-url> visit <page-url>
//   node card-browser-proof-client.mjs <mcp-url> hold <page-url> <seconds>
//     (same, then keeps the page open for <seconds> so the caller can inspect
//      the live Chromium processes, e.g. that renderers are sandboxed)
//
// Prints ONE JSON line:
//   {"url":…, "loaded":true|false, "final_url":…, "http_status":N, "title":…, "text":…, "error":…, "screenshot_bytes":N}
// `loaded` is true only when the navigation succeeded AND the page is not the
// egress guard's refusal page. Exit code is 0 whenever the MCP conversation
// itself worked (the caller judges `loaded`), 1 when the endpoint could not be
// used at all.

const [mcpUrl, cmd, target, holdArg] = process.argv.slice(2)
if (!mcpUrl || !['visit', 'hold'].includes(cmd) || !target) {
  console.error('usage: card-browser-proof-client.mjs <mcp-url> visit|hold <page-url> [seconds]')
  process.exit(2)
}

let sessionId = null
let nextId = 1

async function rpc(method, params, { notify = false } = {}) {
  const body = { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
  if (!notify) body.id = nextId++
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await fetch(mcpUrl, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  if (notify) return null
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`)
  const ct = res.headers.get('content-type') || ''
  const raw = await res.text()
  let msg = null
  if (ct.includes('text/event-stream')) {
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      try {
        const m = JSON.parse(line.slice(5).trim())
        if (m && m.id === body.id) msg = m
      } catch { /* keep scanning */ }
    }
  } else {
    msg = JSON.parse(raw)
  }
  if (!msg) throw new Error(`${method}: no JSON-RPC reply`)
  if (msg.error) throw new Error(`${method}: ${msg.error.message || JSON.stringify(msg.error)}`)
  return msg.result
}

const textOf = (result) => (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')

const out = { url: target, loaded: false, final_url: null, http_status: null, title: null, text: '', error: null, screenshot_bytes: 0 }
try {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'card-browser-proof', version: '1' } })
  await rpc('notifications/initialized', undefined, { notify: true })
  const nav = await rpc('tools/call', { name: 'browser_navigate', arguments: { url: target } })
  const text = textOf(nav)
  out.text = text.slice(0, 1500)
  const title = /Page Title:\s*(.*)/.exec(text)
  out.title = title ? title[1].trim() : null
  const finalUrl = /Page URL:\s*(\S+)/.exec(text)
  out.final_url = finalUrl ? finalUrl[1] : null
  const status = /HTTP status:\s*(\d{3})/.exec(text)
  out.http_status = status ? Number(status[1]) : null
  // The guard answers a refused plain-http hop with its own 403 page; a refused
  // https hop / Playwright's own origin list surface as a navigation error.
  const refused = out.http_status === 403 || /card-browser egress guard|ERR_TUNNEL_CONNECTION_FAILED|ERR_BLOCKED_BY_CLIENT|ERR_PROXY|ERR_ACCESS_DENIED/i.test(text)
  out.loaded = !nav?.isError && !refused
  if (nav?.isError) out.error = text.slice(0, 500)
  if (out.loaded && cmd === 'hold') {
    await rpc('tools/call', { name: 'browser_wait_for', arguments: { time: Math.min(30, Number(holdArg) || 10) } })
  }
  if (out.loaded) {
    const shot = await rpc('tools/call', { name: 'browser_take_screenshot', arguments: { type: 'png' } })
    const img = (shot?.content || []).find((c) => c.type === 'image')
    out.screenshot_bytes = img ? Buffer.from(img.data, 'base64').length : 0
  }
  try { await rpc('tools/call', { name: 'browser_close', arguments: {} }) } catch { /* best effort */ }
} catch (err) {
  out.error = String(err && err.message || err)
  console.log(JSON.stringify(out))
  process.exit(1)
} finally {
  if (sessionId) {
    try { await fetch(mcpUrl, { method: 'DELETE', headers: { 'mcp-session-id': sessionId }, signal: AbortSignal.timeout(5000) }) } catch { /* best effort */ }
  }
}
console.log(JSON.stringify(out))
