/**
 * TEST FIXTURE ONLY (obj 900803). Before white-label polish F2 every fresh DB
 * was seeded with the original author's workspaces and their dev-registry
 * repos / integrations. Production no longer does that (a fresh install starts
 * blank), but many suites were written against those rows. They call this
 * right after initDb() to get the same starting state, explicitly.
 *
 * Import it dynamically AFTER the suite has set DB_PATH (it pulls in the
 * workspace service graph).
 */
import type Database from 'better-sqlite3'
import type { OperatorSeed } from '../db/operator-seed.js'

const LEGACY_WORKSPACES: Array<[slug: string, name: string, shortLabel: string, badge: string, vault: string | null, sort: number]> = [
  ['example', 'Example', 'Example', 'bg-blue-500/20 text-blue-400', '/home/operator/second-brain/workspaces/example', 1],
  ['example-project', 'Example Project', 'WS', 'bg-green-500/20 text-green-400', '/home/operator/second-brain/workspaces/example-project', 2],
  ['operator', 'Operator', 'ML', 'bg-purple-500/20 text-purple-400', '/home/operator/second-brain/workspaces/operator', 3],
  ['example2', 'Example3', 'EXAMPLE2', 'bg-emerald-500/20 text-emerald-400', null, 4],
  ['example5', 'Example Five', 'EXAMPLE5', 'bg-teal-500/20 text-teal-400', '/home/operator/second-brain/workspaces/example5', 5],
]

/** The dev-registry rows production seeded before obj 902485 (test fixture only). */
export const LEGACY_DEV_REGISTRY_SEED: OperatorSeed = {
  workspace_repos: [
    { workspace: 'example', name: 'example-app', github: 'your-org/example-app', repo_path: '/home/operator/projects/example-app', stack: ['react', 'express', 'sqlite'] },
    { workspace: 'example-project', name: 'example-project-platform', github: 'Example-Project/example-project-platform', repo_path: '/home/operator/projects/example-project-platform', stack: ['vite', 'react', 'supabase'] },
    { workspace: 'example2', name: 'example3-platform', github: 'EXAMPLE2/example3-platform', repo_path: '/home/operator/projects/example3-platform', stack: ['next', 'react', 'supabase'] },
  ],
  development_integrations: [
    {
      workspace: 'example-project',
      status: 'connected',
      config: {
        enabled: true,
        display_name: 'Example Project',
        repo: 'Example-Project/example-project-platform',
        ingest_token_hash: '',
        ingest_token_prefix: 'dvi_example-project_',
        allowed_origins: ['https://app.example-project.com'],
        allow_anonymous: false,
        feed_public: false,
        feed_categories: ['feature', 'improvement', 'fix'],
        attachment_storage: { provider: 'supabase', bucket: 'feedback-attachments', project_url: 'https://your-project-ref.supabase.co' },
        notify: { provider: 'resend', from: 'notifications@notify.example-project.com' },
      },
    },
    {
      workspace: 'example2',
      status: 'connected',
      config: {
        enabled: true,
        display_name: 'Example3',
        repo: 'EXAMPLE2/example3-platform',
        ingest_token_hash: '',
        ingest_token_prefix: 'dvi_example2_',
        allowed_origins: [],
        allow_anonymous: false,
        feed_public: false,
        feed_categories: ['feature', 'improvement', 'fix'],
        attachment_storage: { provider: 'supabase', bucket: 'feedback-attachments', project_url: 'https://your-second-project-ref.supabase.co' },
        notify: { provider: 'none' },
      },
    },
  ],
  routines: [],
  dev_feedback_instances: [],
}

export async function seedLegacyWorkspaces(db: Database.Database): Promise<void> {
  const ins = db.prepare(
    `INSERT OR IGNORE INTO workspaces
       (slug, name, short_label, badge_color, vault_path, doc_read_roots, doc_write_roots, default_agent_pool, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const [slug, name, label, badge, vault, sort] of LEGACY_WORKSPACES) {
    const roots = vault ? [vault, '/home/operator/second-brain/shared', '/home/operator/ai-workspace/agents', '/home/operator/ai-workspace/skills'] : []
    ins.run(slug, name, label, badge, vault, JSON.stringify(roots), JSON.stringify(vault ? [vault] : []),
      JSON.stringify(['cto', 'cmo', 'coo', 'cfo', 'general']), sort)
  }
  // The dev registry seeds repos / integrations only into workspaces that exist.
  // obj 902485: those rows now come from the operator-only seed, which tests
  // never read; the legacy rows these suites were written against live here.
  const { seedDevelopmentRegistry } = await import('../db/schema/development.js')
  seedDevelopmentRegistry(db, LEGACY_DEV_REGISTRY_SEED)
  // services/workspaces.ts caches the table — make the new rows visible.
  const { invalidateWorkspacesCache } = await import('../services/workspaces.js')
  invalidateWorkspacesCache()
}
