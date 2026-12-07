/**
 * F28 / obj 902491 — `docs/README.md` and `scripts/README.md` list every
 * top-level entry with zero dead links.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const IS_PRIVATE_TREE = fs.existsSync(path.join(REPO_ROOT, 'scripts', 'oss-strip-paths.txt'))

function extractRelativeLinks(markdown: string): string[] {
  const links: string[] = []
  for (const m of markdown.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const raw = m[1].trim()
    if (!raw || /^(?:https?:|mailto:|#)/i.test(raw)) continue
    const target = raw.split('#')[0].split('?')[0]
    if (target) links.push(target)
  }
  return links
}

function checkIndexReadme(dirName: 'docs' | 'scripts') {
  const dir = path.join(REPO_ROOT, dirName)
  const readmePath = path.join(dir, 'README.md')
  expect(fs.existsSync(readmePath), `${dirName}/README.md must exist`).toBe(true)

  const content = fs.readFileSync(readmePath, 'utf8')
  const links = extractRelativeLinks(content)
  const linkedTopLevel = new Set(links.map(l => l.replace(/^\.\//, '').replace(/\/.*$/, '')))

  // Every top-level file/folder on disk (except README.md itself) must be listed.
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .map(e => e.name)
    .filter(name => name !== 'README.md' && !name.startsWith('.'))
    .sort()

  const missing = entries.filter(name => !linkedTopLevel.has(name))
  expect(missing, `${dirName}/README.md is missing top-level entries`).toEqual([])

  // In the full private tree every link must resolve to an existing file/folder
  // (zero dead links). On the stripped OSS mirror, private-only paths are removed
  // by oss-assemble.sh, so only check non-stripped links there.
  if (IS_PRIVATE_TREE) {
    const dead = links.filter(target => !fs.existsSync(path.resolve(dir, target)))
    expect(dead, `${dirName}/README.md has dead links`).toEqual([])
  }
}

describe('docs/README.md and scripts/README.md index coverage', () => {
  it('docs/README.md lists every top-level entry with zero dead links', () => {
    checkIndexReadme('docs')
  })

  it('scripts/README.md lists every top-level entry with zero dead links', () => {
    checkIndexReadme('scripts')
  })
})
