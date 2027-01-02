// obj 905483 — repo-root apps/ reaches the command-center container.
// apps/ sits outside the app/ Docker build context, so the image never holds
// it: on a Docker deploy the Apps section was empty (GET /api/apps -> []).
// Both compose files must mount repo-root apps/ into the app container and
// point CC_APPS_DIR at the mount target, and appsDir() must resolve there
// whatever the working folder is. Parsed from the real files, no docker needed.
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { parse } from 'yaml'
import { appsDir, loadApps } from '../services/apps-platform.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const CONTAINER_APPS = '/app/apps'

type Service = { build?: { context?: string }; volumes?: unknown[]; environment?: Record<string, string> }

function appService(file: string): Service | undefined {
  const doc = parse(fs.readFileSync(path.join(REPO, file), 'utf8')) as { services?: Record<string, Service> }
  return doc.services?.['command-center']
}

/** The bind mounts of a service as [host source resolved from the compose file, container target, mode]. */
function binds(file: string): Array<{ source: string; target: string; mode: string }> {
  return (appService(file)?.volumes ?? [])
    .filter((v): v is string => typeof v === 'string')
    .map((v) => {
      const [source, target, mode = 'rw'] = v.split(':')
      return { source: path.resolve(REPO, path.dirname(file), source), target, mode }
    })
}

const FILES = [
  // Client / fresh-server installs (install.sh, update, the public tree).
  { file: 'install/docker-compose.yml', hostApps: path.join(REPO, 'apps') },
  // The upstream operator's own host layout: the checkout lives under its projects folder.
  // The public mirror replaces this file with a stub that only includes the
  // install stack, so it is checked only where it defines the app service.
  { file: 'docker-compose.yml', hostApps: '/home/operator/projects/operationkit/apps' },
].filter(({ file }) => file.startsWith('install/') || appService(file) !== undefined)

const savedEnv = process.env.CC_APPS_DIR
const savedCwd = process.cwd()
afterEach(() => {
  if (savedEnv === undefined) delete process.env.CC_APPS_DIR
  else process.env.CC_APPS_DIR = savedEnv
  process.chdir(savedCwd)
})

describe.each(FILES)('$file — repo-root apps/ in the command-center container', ({ file, hostApps }) => {
  it('builds from app/ only, so apps/ cannot come from the image', () => {
    expect(path.resolve(REPO, path.dirname(file), appService(file)?.build?.context ?? '')).toBe(path.join(REPO, 'app'))
  })

  it('mounts repo-root apps/ read-only at /app/apps', () => {
    const mount = binds(file).find((b) => b.target === CONTAINER_APPS)
    expect(mount, `${file} has no volume with target ${CONTAINER_APPS}`).toBeDefined()
    expect(mount?.source).toBe(hostApps)
    expect(mount?.mode).toBe('ro')
  })

  it('points CC_APPS_DIR at the mount target, and appsDir() resolves to it from any working folder', () => {
    const fromCompose = appService(file)?.environment?.CC_APPS_DIR
    expect(fromCompose).toBe(CONTAINER_APPS)
    process.env.CC_APPS_DIR = String(fromCompose)
    expect(appsDir()).toBe(CONTAINER_APPS)
    process.chdir(os.tmpdir())
    expect(appsDir()).toBe(CONTAINER_APPS)
  })
})

describe('the folder the mount carries', () => {
  it('serves every app in repo-root apps/ when CC_APPS_DIR points at it (content-studio on the private tree)', () => {
    process.env.CC_APPS_DIR = path.join(REPO, 'apps')
    const slugs = loadApps().map((a) => a.slug)
    expect(slugs).toContain('hello-app')
    // The public mirror strips apps/content-studio: expect it only where the folder exists.
    if (fs.existsSync(path.join(REPO, 'apps/content-studio/app.json'))) expect(slugs).toContain('content-studio')
    else expect(slugs).not.toContain('content-studio')
  })

  it('an apps/ folder that is missing or empty gives an empty list, not an error', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-mount-'))
    try {
      process.env.CC_APPS_DIR = empty
      expect(loadApps()).toEqual([])
      process.env.CC_APPS_DIR = path.join(empty, 'not-there')
      expect(loadApps()).toEqual([])
    } finally {
      fs.rmSync(empty, { recursive: true, force: true })
    }
  })

  // The strip list is itself private-only: the public mirror does not carry it,
  // so this is checked in the private tree, where the publish step reads it.
  const STRIP_LIST = path.join(REPO, 'scripts/oss-strip-paths.txt')
  it.runIf(fs.existsSync(STRIP_LIST))('stays out of the public mirror: the strip list still drops apps/content-studio/', () => {
    const strip = fs.readFileSync(STRIP_LIST, 'utf8').split('\n').map((l) => l.trim())
    expect(strip).toContain('prefix:apps/content-studio/')
  })
})
