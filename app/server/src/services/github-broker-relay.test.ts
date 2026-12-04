/**
 * obj 901943: the pure halves of the GitHub relay. The git endpoint parser and
 * the gh allowlist decide what may reach github.com with the owner's credential;
 * the host runner keeps that credential in gh's own env and out of its output.
 */
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import {
  checkGhArgs,
  parseGitRelayRequest,
  runGhOnHost,
  scrubCredential,
  githubGitUrl,
  assertGithubRelayUrl,
  isGithubRelayUrlAllowed,
  githubRelayFetch,
  __setGithubFetchForTests,
  GithubRelayHostError,
  GITHUB_RELAY_MAX_REDIRECTS,
} from './github-broker-relay.js'

const FAKE_CRED = 'github_pat_11RELAYTEST_notARealToken_000000'

describe('parseGitRelayRequest', () => {
  it('accepts the three smart-HTTP endpoints and marks pushes as writes', () => {
    const a = parseGitRelayRequest('Acme/App.git/info/refs', 'GET', 'git-upload-pack')
    expect(a).toMatchObject({ ok: true, repo: 'acme/app', write: false })
    if (a.ok) expect(githubGitUrl(a)).toBe('https://github.com/acme/app.git/info/refs?service=git-upload-pack')
    expect(parseGitRelayRequest('acme/app/info/refs', 'GET', 'git-receive-pack')).toMatchObject({ ok: true, write: true })
    expect(parseGitRelayRequest('acme/app.git/git-upload-pack', 'POST', undefined)).toMatchObject({ ok: true, write: false })
    expect(parseGitRelayRequest('acme/app.git/git-receive-pack', 'POST', undefined)).toMatchObject({ ok: true, write: true })
  })
  it('refuses everything else', () => {
    for (const [rest, method, svc] of [
      ['acme/app.git/info/refs', 'GET', undefined],
      ['acme/app.git/info/refs', 'POST', 'git-upload-pack'],
      ['acme/app.git/git-upload-pack', 'GET', undefined],
      ['acme/app.git/info/lfs/objects/batch', 'POST', undefined],
      ['acme/app.git/objects/info/packs', 'GET', undefined],
      ['acme/../app.git/info/refs', 'GET', 'git-upload-pack'],
      ['acme/app.git/extra/info/refs', 'GET', 'git-upload-pack'],
      ['', 'GET', 'git-upload-pack'],
    ] as const) {
      expect(parseGitRelayRequest(rest, method, svc).ok, `${method} ${rest} ${svc}`).toBe(false)
    }
  })
})

describe('checkGhArgs', () => {
  const ctx = { repo: 'git@github.com:Acme/App.git', branch: 'feat/z' }
  it('keeps the argv, drops -R, and pins the repo', () => {
    expect(checkGhArgs(['pr', 'list', '-R', 'acme/app', '--state', 'open'], ctx)).toEqual({ ok: true, repo: 'acme/app', argv: ['pr', 'list', '--state', 'open'] })
    expect(checkGhArgs(['--repo=Acme/App', 'issue', 'view', '4'], {})).toEqual({ ok: true, repo: 'acme/app', argv: ['issue', 'view', '4'] })
  })
  it('names the session branch for pr commands with no PR, right after the subcommand', () => {
    expect(checkGhArgs(['pr', 'checks', '--json', 'name'], ctx)).toMatchObject({ argv: ['pr', 'checks', 'feat/z', '--json', 'name'] })
    expect(checkGhArgs(['pr', 'checks', '12'], ctx)).toMatchObject({ argv: ['pr', 'checks', '12'] })
    // A value flag's value is not mistaken for the PR.
    expect(checkGhArgs(['pr', 'comment', '--body', 'hi'], ctx)).toMatchObject({ argv: ['pr', 'comment', 'feat/z', '--body', 'hi'] })
    expect(checkGhArgs(['pr', 'create', '--title', 't', '--body', 'b', '--head', 'other'], ctx)).toMatchObject({ argv: ['pr', 'create', '--title', 't', '--body', 'b', '--head', 'other'] })
    expect(checkGhArgs(['pr', 'view'], { repo: 'acme/app', branch: '--evil' })).toMatchObject({ argv: ['pr', 'view'] })
  })
  it('a body or title may mention another repo; a positional URL may not', () => {
    expect(checkGhArgs(['pr', 'create', '--title', 'x', '--body=see https://github.com/x/y'], ctx).ok).toBe(true)
    expect(checkGhArgs(['pr', 'view', 'https://github.com/acme/app/pull/3'], ctx).ok).toBe(true)
    expect(checkGhArgs(['pr', 'view', 'https://github.com/x/y/pull/3'], ctx)).toMatchObject({ ok: false, code: 'repo_out_of_scope' })
    expect(checkGhArgs(['repo', 'view', 'x/y'], ctx)).toMatchObject({ ok: false, code: 'repo_out_of_scope' })
  })
  it('gh api: repo-scoped REST only, placeholders filled, no traversal or file reads', () => {
    expect(checkGhArgs(['api', 'repos/{owner}/{repo}/pulls/1/comments', '--paginate'], ctx)).toEqual({ ok: true, repo: 'acme/app', argv: ['api', 'repos/acme/app/pulls/1/comments', '--paginate'] })
    expect(checkGhArgs(['api', '/repos/acme/app?per_page=1'], ctx).ok).toBe(true)
    expect(checkGhArgs(['api', '-X', 'PATCH', 'repos/acme/app/pulls/1', '-f', 'title=x', '-F', 'draft=false'], ctx).ok).toBe(true)
    for (const args of [
      ['api', 'repos/acme/app-other/issues'],
      ['api', 'repos/acme/app/%2e%2e/%2e%2e/user'],
      ['api', 'repos/acme/app/./../x'],
      ['api', 'orgs/acme/repos'],
      ['api', 'graphql'],
      ['api', 'repos/acme/app/issues', '--field=body=@secret.txt'],
      ['api', 'repos/acme/app/issues', 'extra'],
    ]) {
      expect(checkGhArgs(args, ctx).ok, args.join(' ')).toBe(false)
    }
  })
  it('a flag that is a switch in some subcommand never hides the target from the repo check', () => {
    for (const args of [
      ['pr', 'view', '-c', 'https://github.com/x/y/pull/1'],
      ['pr', 'merge', '-s', 'https://github.com/x/y/pull/1'],
      ['pr', 'review', '-a', 'https://github.com/x/y/pull/1'],
      ['pr', 'merge', '-r', 'https://github.com/x/y/pull/1'],
      ['pr', 'merge', '-m', 'https://github.com/x/y/pull/1'],
      ['issue', 'view', '-c', 'https://github.com/x/y/issues/1'],
    ]) {
      expect(checkGhArgs(args, ctx), args.join(' ')).toMatchObject({ ok: false, code: 'repo_out_of_scope' })
    }
    // gh api: -i is --include (a switch), so the path after it is still the path.
    expect(checkGhArgs(['api', '-i', 'user'], ctx).ok).toBe(false)
    expect(checkGhArgs(['api', '-i', 'repos/acme/app/pulls'], ctx)).toMatchObject({ ok: true, argv: ['api', '-i', 'repos/acme/app/pulls'] })
  })
  it('no host file reads: -F / -T on pr and issue, --template on create, combined -Fk=@file on api', () => {
    for (const args of [
      ['pr', 'create', '-F', '/etc/passwd'],
      ['issue', 'create', '-F/etc/passwd'],
      ['pr', 'create', '-T', 'x'],
      ['pr', 'create', '--template', '/etc/passwd'],
      ['api', 'repos/acme/app/issues', '-Fbody=@/etc/passwd'],
      ['api', 'repos/acme/app/issues', '-F', 'body'],
    ]) {
      expect(checkGhArgs(args, ctx), args.join(' ')).toMatchObject({ ok: false, code: 'gh_flag_not_allowed' })
    }
    expect(checkGhArgs(['pr', 'view', '--template', '{{.title}}'], ctx).ok).toBe(true)
  })
  it('a read-only session cannot slip a write through a combined short flag', () => {
    const ro = { ...ctx, readOnly: true }
    expect(checkGhArgs(['api', '-XPOST', 'repos/acme/app/issues'], ro)).toMatchObject({ ok: false, code: 'read_only_session' })
    expect(checkGhArgs(['api', 'repos/acme/app/issues', '-ftitle=x'], ro)).toMatchObject({ ok: false, code: 'read_only_session' })
    expect(checkGhArgs(['api', '--method=DELETE', 'repos/acme/app/labels/x'], ro)).toMatchObject({ ok: false, code: 'read_only_session' })
    expect(checkGhArgs(['api', 'repos/acme/app/pulls'], ro).ok).toBe(true)
  })
  it('refuses commands outside the allowlist and malformed input', () => {
    for (const args of [[], ['auth', 'token'], ['pr', 'checkout', '1'], ['pr'], ['gist', 'create'], ['search', 'repos', 'x'], ['codespace', 'ssh'], ['pr', 'list', '--', 'x'], ['pr', 'list', 'a\0b']]) {
      expect(checkGhArgs(args, ctx).ok, JSON.stringify(args)).toBe(false)
    }
    expect(checkGhArgs(['pr', 'list'], {})).toMatchObject({ ok: false, code: 'repo_required' })
  })
})

describe('runGhOnHost', () => {
  const saved = { bin: process.env.CC_BROKER_GH_BIN, sentinel: process.env.CC_SERVER_ONLY_SENTINEL }
  afterEach(() => {
    if (saved.bin === undefined) delete process.env.CC_BROKER_GH_BIN
    else process.env.CC_BROKER_GH_BIN = saved.bin
    if (saved.sentinel === undefined) delete process.env.CC_SERVER_ONLY_SENTINEL
    else process.env.CC_SERVER_ONLY_SENTINEL = saved.sentinel
  })
  it('gives gh a fresh empty HOME/cwd and a minimal env (no server env), and scrubs the credential from its output', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-fake-host-gh-'))
    const bin = path.join(dir, 'gh')
    fs.writeFileSync(bin, '#!/bin/sh\necho "cwd=$(pwd) home=$HOME repo=$GH_REPO sentinel=${CC_SERVER_ONLY_SENTINEL:-none} files=$(ls -A | wc -l) args=$*"\necho "token=$GH_TOKEN" >&2\nexit 4\n', { mode: 0o755 })
    if (spawnSync(bin).status !== 4) return // noexec tmp: nothing to prove here
    process.env.CC_BROKER_GH_BIN = bin
    process.env.CC_SERVER_ONLY_SENTINEL = 'server-secret-value'
    const r = await runGhOnHost({ ok: true, repo: 'acme/app', argv: ['pr', 'list'] }, FAKE_CRED)
    const out = r.stdout.toString()
    expect(r.code).toBe(4)
    expect(out).toContain('repo=acme/app')
    expect(out).toContain('sentinel=none')
    expect(out).toContain('files=0')
    expect(out).toContain('args=pr list')
    const m = /cwd=(\S+) home=(\S+)/.exec(out)
    expect(m?.[1]).toBe(m?.[2])
    expect(fs.existsSync(m![1])).toBe(false) // cleaned up
    expect(r.stderr.toString()).toBe('token=[REDACTED]\n')
  })
  it('scrubCredential replaces every copy and leaves other bytes alone', () => {
    expect(scrubCredential(Buffer.from(`a ${FAKE_CRED} b ${FAKE_CRED}`), FAKE_CRED).toString()).toBe('a [REDACTED] b [REDACTED]')
    const bin = Buffer.from([0, 255, 1])
    expect(scrubCredential(bin, FAKE_CRED)).toBe(bin)
  })
})

describe('outbound host allowlist (obj 902147, CodeQL js/request-forgery)', () => {
  afterEach(() => __setGithubFetchForTests(null))

  it('allows https github.com and api.github.com only', () => {
    for (const u of [
      'https://github.com/acme/app.git/info/refs?service=git-upload-pack',
      'https://GitHub.com/acme/app.git/git-upload-pack',
      'https://api.github.com/repos/acme/app',
      'https://github.com:443/acme/app.git/info/refs',
    ]) {
      expect(isGithubRelayUrlAllowed(u), u).toBe(true)
    }
    expect(assertGithubRelayUrl('https://api.github.com/repos/acme/app').hostname).toBe('api.github.com')
  })

  it('rejects other hosts, look-alikes, userinfo, raw IPs, other schemes and ports', () => {
    for (const u of [
      'https://evil.example/',
      'https://github.com.evil.example/acme/app.git/info/refs',
      'https://evilgithub.com/acme/app.git/info/refs',
      'https://gist.github.com/acme/app',
      'https://uploads.github.com/repos/acme/app',
      'https://githubusercontent.com/',
      'https://github.com@evil.example/acme/app.git',
      'https://x-access-token:secret@github.com/acme/app.git/info/refs',
      'https://user@github.com/acme/app.git',
      'https://140.82.112.3/acme/app.git/info/refs',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/',
      'https://0x8c527003/',
      'http://github.com/acme/app.git/info/refs',
      'ssh://github.com/acme/app.git',
      'file:///etc/passwd',
      'https://github.com:8443/acme/app.git/info/refs',
      '//github.com/acme/app.git',
      '/acme/app.git/info/refs',
      '',
      'not a url',
    ]) {
      expect(isGithubRelayUrlAllowed(u), u).toBe(false)
      expect(() => assertGithubRelayUrl(u), u).toThrow(GithubRelayHostError)
    }
  })

  it('githubGitUrl always lands on github.com', () => {
    const t = parseGitRelayRequest('acme/app.git/git-receive-pack', 'POST', undefined)
    expect(t.ok).toBe(true)
    if (t.ok) expect(new URL(githubGitUrl(t)).hostname).toBe('github.com')
  })

  it('githubGitUrl builds the URL from the constant origin: the same URLs as before for real repos', () => {
    const cases: Array<[string, string, string | undefined, string]> = [
      ['Acme/App.git/info/refs', 'GET', 'git-upload-pack', 'https://github.com/acme/app.git/info/refs?service=git-upload-pack'],
      ['acme/my.app_x-1/info/refs', 'GET', 'git-receive-pack', 'https://github.com/acme/my.app_x-1.git/info/refs?service=git-receive-pack'],
      ['acme/app.git/git-upload-pack', 'POST', undefined, 'https://github.com/acme/app.git/git-upload-pack'],
      ['acme/app/git-receive-pack', 'POST', undefined, 'https://github.com/acme/app.git/git-receive-pack'],
    ]
    for (const [rest, method, svc, want] of cases) {
      const t = parseGitRelayRequest(rest, method, svc)
      expect(t.ok, rest).toBe(true)
      if (t.ok) expect(githubGitUrl(t), rest).toBe(want)
    }
  })

  it('githubGitUrl never lets a forged target change the host, path depth, query or endpoint', () => {
    const base = parseGitRelayRequest('acme/app.git/git-upload-pack', 'POST', undefined)
    if (!base.ok) throw new Error('setup')
    // A target object built by hand (not by the parser) with hostile fields.
    for (const repo of ['evil.example/x', '@evil.example/x', 'acme/app/../../evil', 'acme/app?x=1', 'acme/app#frag', 'acme/a%2f..', '//evil.example/x', 'acme']) {
      const forged = { ...base, repo }
      let url: string | null = null
      try { url = githubGitUrl(forged) } catch (e) { expect(e, repo).toBeInstanceOf(GithubRelayHostError) }
      if (url) {
        const u = new URL(url)
        expect(u.origin, repo).toBe('https://github.com')
        expect(u.pathname.split('/').length, `${repo} → ${url}`).toBe(4)
        expect(u.search, repo).toBe('')
        expect(u.hash, repo).toBe('')
      }
    }
    expect(() => githubGitUrl({ ...base, service: 'git-upload-pack?x=1' as never })).toThrow(GithubRelayHostError)
    const odd = githubGitUrl({ ...base, suffix: '../../evil' as never })
    expect(odd).toBe('https://github.com/acme/app.git/git-upload-pack')
  })

  it('parseGitRelayRequest returns constant endpoint/service values, never the request text', () => {
    const a = parseGitRelayRequest('acme/app.git/info/refs', 'GET', 'git-upload-pack')
    const b = parseGitRelayRequest('acme/app.git/git-receive-pack', 'PUT', undefined)
    expect(a).toEqual({ ok: true, repo: 'acme/app', suffix: 'info/refs', service: 'git-upload-pack', write: false })
    expect(b).toMatchObject({ ok: false, code: 'git_method', error: 'git-receive-pack is POST only.' })
    expect(parseGitRelayRequest('acme/app.git/info/refs', 'GET', '<script>alert(1)</script>')).toMatchObject({ ok: false, code: 'git_dumb_http' })
  })

  it('assertGithubRelayUrl rebuilds on the constant origin; a // path stays a path on github.com', () => {
    const u = assertGithubRelayUrl('https://GitHub.com//evil.example/x?y=1')
    expect(u.origin).toBe('https://github.com')
    expect(u.href).toBe('https://github.com//evil.example/x?y=1')
    expect(assertGithubRelayUrl('https://api.github.com/repos/acme/app?per_page=1').href).toBe('https://api.github.com/repos/acme/app?per_page=1')
    expect(assertGithubRelayUrl('https://github.com:443/acme/app.git/info/refs').href).toBe('https://github.com/acme/app.git/info/refs')
  })

  it('refuses a disallowed URL before the transport is called', async () => {
    const calls: string[] = []
    __setGithubFetchForTests(async url => { calls.push(url); return new Response('ok') })
    await expect(githubRelayFetch()('https://evil.example/x', { method: 'GET' })).rejects.toBeInstanceOf(GithubRelayHostError)
    await expect(githubRelayFetch()('https://github.com@evil.example/x', { method: 'GET' })).rejects.toBeInstanceOf(GithubRelayHostError)
    expect(calls).toEqual([])
  })

  it('never lets the transport follow redirects itself', async () => {
    const seen: (RequestRedirect | undefined)[] = []
    __setGithubFetchForTests(async (_url, init) => { seen.push(init.redirect); return new Response('ok') })
    await githubRelayFetch()('https://github.com/a/b.git/info/refs', { method: 'GET', redirect: 'follow' })
    await githubRelayFetch()('https://github.com/a/b.git/git-upload-pack', { method: 'POST', redirect: 'manual' })
    expect(seen).toEqual(['manual', 'manual'])
  })

  it('follows an allowed redirect, dropping authorization when the origin changes', async () => {
    const calls: { url: string; auth: string | null }[] = []
    __setGithubFetchForTests(async (url, init) => {
      calls.push({ url, auth: new Headers(init.headers).get('authorization') })
      if (calls.length === 1) return new Response(null, { status: 301, headers: { location: '/acme/new.git/info/refs' } })
      if (calls.length === 2) return new Response(null, { status: 302, headers: { location: 'https://api.github.com/repos/acme/new' } })
      return new Response('done')
    })
    const res = await githubRelayFetch()('https://github.com/acme/old.git/info/refs', { method: 'GET', headers: { authorization: 'Basic abc' } })
    expect(await res.text()).toBe('done')
    expect(calls).toEqual([
      { url: 'https://github.com/acme/old.git/info/refs', auth: 'Basic abc' },
      { url: 'https://github.com/acme/new.git/info/refs', auth: 'Basic abc' },
      { url: 'https://api.github.com/repos/acme/new', auth: null },
    ])
  })

  it('refuses a redirect off the allowlist without requesting it', async () => {
    for (const loc of ['https://evil.example/', 'https://github.com.evil.example/', 'https://a:b@github.com/', 'https://10.0.0.1/', 'http://github.com/']) {
      const calls: string[] = []
      __setGithubFetchForTests(async url => {
        calls.push(url)
        return new Response(null, { status: 302, headers: { location: loc } })
      })
      await expect(githubRelayFetch()('https://github.com/a/b.git/info/refs', { method: 'GET' }), loc).rejects.toBeInstanceOf(GithubRelayHostError)
      expect(calls, loc).toEqual(['https://github.com/a/b.git/info/refs'])
    }
  })

  it('returns a redirect as-is when the caller asked for manual (POST), and caps redirect chains', async () => {
    __setGithubFetchForTests(async () => new Response(null, { status: 307, headers: { location: 'https://evil.example/' } }))
    const res = await githubRelayFetch()('https://github.com/a/b.git/git-upload-pack', { method: 'POST', redirect: 'manual' })
    expect(res.status).toBe(307)

    let n = 0
    __setGithubFetchForTests(async () => { n++; return new Response(null, { status: 302, headers: { location: `https://github.com/loop/${n}` } }) })
    await expect(githubRelayFetch()('https://github.com/a/b', { method: 'GET' })).rejects.toThrow(/too many redirects/)
    expect(n).toBe(GITHUB_RELAY_MAX_REDIRECTS + 1)
  })
})
