// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { api, ApiError } from './api'

describe('api.post FormData handling', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('sends FormData directly without forcing Content-Type: application/json', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ added: 1 }), { status: 202, headers: { 'Content-Type': 'application/json' } }),
    )
    const fd = new FormData()
    fd.append('files', new Blob(['hello'], { type: 'text/plain' }), 'hello.txt')

    const res = await api.post<{ added: number }>('/kb-ingest/upload?workspace=main', fd)
    expect(res).toEqual({ added: 1 })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe('/api/kb-ingest/upload?workspace=main')
    expect(init?.body).toBe(fd)
    expect(init?.headers).toBeUndefined()
  })

  it('surfaces ApiError with status and parsed body on non-2xx FormData response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'File too large' }), { status: 400, headers: { 'Content-Type': 'application/json' } }),
    )
    const fd = new FormData()
    await expect(api.post('/kb-ingest/upload?workspace=main', fd)).rejects.toMatchObject({
      status: 400,
      message: 'File too large',
    } satisfies Partial<ApiError>)
  })
})
