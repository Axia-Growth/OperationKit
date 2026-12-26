#!/usr/bin/env python3
"""ci-pr-freshness.py - is this pull_request run still for the PR's CURRENT head?

Commit-freshness guard for .github/workflows/gate.yml (obj 904857, design from
card 902651). A run whose head commit has already been replaced by a newer push
produces no evidence anyone will read: branch protection evaluates the `gate`
check of the PR's CURRENT head, and the newer push has its own run.

USAGE:  ci-pr-freshness.py <owner/repo> <pr-number> <event-head-sha>
ENV:    GH_TOKEN (or GITHUB_TOKEN) - token with pull-requests: read
        GITHUB_API_URL              - API base (default https://api.github.com)
OUTPUT: exactly one line on stdout, `stale=true` or `stale=false`
        (append it to $GITHUB_OUTPUT); the reason goes to stderr.
EXIT:   always 0.

FAIL OPEN. `stale=true` is printed ONLY when the API answered, the answer
carries a full 40-hex head sha, and that sha differs from <event-head-sha>.
Anything else (no PR number, bad input, HTTP error, rate limit, timeout,
malformed JSON, no token) prints `stale=false`, so the full suite runs.
Note: `github.sha` on a pull_request run is the MERGE commit; the caller must
pass `github.event.pull_request.head.sha`.
"""
import json
import os
import re
import sys
import urllib.request

SHA = re.compile(r'^[0-9a-f]{40}$')


def decide(event_sha, current_sha):
    """(stale, reason) from the event's head sha and the API's current head sha."""
    if not SHA.match(event_sha or ''):
        return False, f'event head sha {event_sha!r} is not a full sha'
    if not SHA.match(current_sha or ''):
        return False, f'PR head sha from the API {current_sha!r} is not a full sha'
    if current_sha == event_sha:
        return False, f'{event_sha} is the PR head'
    return True, f'{event_sha} was superseded: the PR head is now {current_sha}'


def current_head(repo, pr):
    api = os.environ.get('GITHUB_API_URL') or 'https://api.github.com'
    token = os.environ.get('GH_TOKEN') or os.environ.get('GITHUB_TOKEN') or ''
    req = urllib.request.Request(f'{api.rstrip("/")}/repos/{repo}/pulls/{pr}', headers={
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'gate-freshness-guard',
        **({'Authorization': f'Bearer {token}'} if token else {}),
    })
    with urllib.request.urlopen(req, timeout=15) as resp:
        return ((json.load(resp) or {}).get('head') or {}).get('sha')


def main(argv):
    try:
        if len(argv) != 4:
            return False, 'usage: ci-pr-freshness.py <owner/repo> <pr-number> <event-head-sha>'
        repo, pr, event_sha = argv[1], argv[2], argv[3]
        if not re.match(r'^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$', repo):
            return False, f'bad repo {repo!r}'
        if not re.match(r'^[1-9][0-9]*$', pr):
            return False, f'no PR number ({pr!r})'
        if not SHA.match(event_sha):
            return False, f'event head sha {event_sha!r} is not a full sha'
        return decide(event_sha, current_head(repo, pr))
    except Exception as e:  # noqa: BLE001 - fail open on ANY error, by design
        return False, f'lookup failed ({type(e).__name__}: {e})'


if __name__ == '__main__':
    stale, reason = main(sys.argv)
    print(f'freshness: {"STALE" if stale else "fresh/unknown -> run everything"}: {reason}', file=sys.stderr)
    print(f'stale={"true" if stale else "false"}')
    sys.exit(0)
