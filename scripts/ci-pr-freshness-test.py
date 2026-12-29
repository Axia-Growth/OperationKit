#!/usr/bin/env python3
"""ci-pr-freshness-test.py - fixture test for scripts/ci-pr-freshness.py (obj 904857).

Runs the real script as a subprocess against a local fake GitHub API and checks
the one line it prints. Only a clean "the head is a different commit" answer may
say stale=true; every error path must fail OPEN (stale=false = run everything).

USAGE: scripts/ci-pr-freshness-test.py      EXIT: 0 all pass, 1 otherwise.
"""
import http.server
import json
import os
import subprocess
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, 'scripts', 'ci-pr-freshness.py')
A = 'a' * 40
B = 'b' * 40
ROUTES = {}  # path -> (status, body)
SEEN = []


class Api(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        SEEN.append((self.path, self.headers.get('Authorization')))
        status, body = ROUTES.get(self.path, (404, '{"message":"Not Found"}'))
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Api)
threading.Thread(target=srv.serve_forever, daemon=True).start()
API = f'http://127.0.0.1:{srv.server_address[1]}'
failed = 0


def run(args, api=API, token='t0k'):
    env = {k: v for k, v in os.environ.items() if k not in ('GH_TOKEN', 'GITHUB_TOKEN')}
    env['GITHUB_API_URL'] = api
    if token:
        env['GH_TOKEN'] = token
    r = subprocess.run([sys.executable, SCRIPT, *args], env=env, capture_output=True, text=True, timeout=60)
    return r.returncode, r.stdout, r.stderr


def expect(name, want, args, **kw):
    global failed
    code, out, err = run(args, **kw)
    ok = code == 0 and out == f'stale={want}\n'
    print(f"  {'PASS' if ok else 'FAIL'}  {name} -> stale={want}")
    if not ok:
        failed = 1
        print(f'        exit={code} stdout={out!r} stderr={err!r}')


def pr(n, head):
    ROUTES[f'/repos/o/r/pulls/{n}'] = (200, json.dumps({'number': n, 'head': {'sha': head}}))


pr(1, A)
expect('fresh: run sha is the PR head', 'false', ['o/r', '1', A])
expect('stale: the PR head is a newer commit', 'true', ['o/r', '1', B])
if not any(p == '/repos/o/r/pulls/1' and a == 'Bearer t0k' for p, a in SEEN):
    failed = 1
    print('  FAIL  token was not sent as a Bearer header')
ROUTES['/repos/o/r/pulls/2'] = (500, '{"message":"boom"}')
expect('API 500 fails open', 'false', ['o/r', '2', A])
ROUTES['/repos/o/r/pulls/3'] = (403, '{"message":"API rate limit exceeded"}')
expect('rate limited (403) fails open', 'false', ['o/r', '3', A])
ROUTES['/repos/o/r/pulls/4'] = (200, 'not json')
expect('malformed JSON fails open', 'false', ['o/r', '4', A])
ROUTES['/repos/o/r/pulls/5'] = (200, '{"head":{}}')
expect('answer without a head sha fails open', 'false', ['o/r', '5', A])
pr(6, 'abc123')
expect('short/odd head sha from the API fails open', 'false', ['o/r', '6', A])
expect('PR not found (404) fails open', 'false', ['o/r', '999', A])
expect('missing PR number fails open', 'false', ['o/r', '', A])
expect('event head sha missing fails open', 'false', ['o/r', '1', ''])
expect('wrong argument count fails open', 'false', ['o/r', '1'])
expect('unreachable API fails open', 'false', ['o/r', '1', B], api='http://127.0.0.1:1')
expect('no token, API refuses (404) fails open', 'false', ['o/r', '999', B], token='')

srv.shutdown()
print('ci-pr-freshness test: ALL PASS' if not failed else 'ci-pr-freshness test: FAILURES')
sys.exit(failed)
