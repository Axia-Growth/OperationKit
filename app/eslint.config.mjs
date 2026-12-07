// Minimal, bug-catching ESLint config (obj 902475, audit F11 / §3.3).
//
// Scope: app/shared, app/server/src, app/client/src. No formatting rules
// (no Prettier, no style). The aim is a lint pass that exits 0 on today's tree
// and fails on new bugs of a few known kinds, not a warning flood.
//
//   errors (block CI):  react-hooks/rules-of-hooks (client), no-control-regex, no-empty
//                       (empty catch allowed), @typescript-eslint/no-unused-vars
//                       (`_`-prefixed names ignored), no-constant-condition,
//                       no-dupe-keys
//   warnings:           react-hooks/exhaustive-deps (client only),
//                       @typescript-eslint/no-explicit-any (prod files; off in tests)
//   off:                no-console (the server logs with console.* on purpose)
//
// Phase 2 (a separate PR, NOT this one): type-aware rules such as
// @typescript-eslint/no-floating-promises / no-misused-promises via
// `projectService: true`.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

// Node globals for the two plain .mjs files under server/src (TypeScript files
// get `no-undef` turned off by typescript-eslint, since tsc checks names).
const nodeGlobals = Object.fromEntries(
  ['process', 'console', 'Buffer', 'URL', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'structuredClone']
    .map((name) => [name, 'readonly']),
);

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      // Everything outside the three linted trees (telegram-contactbook, jail, browser, …).
      '*/**',
      '!shared/**',
      '!server/',
      '!server/src/**',
      '!client/',
      '!client/src/**',
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,mjs,js}'],
    linterOptions: {
      // Many existing `eslint-disable` comments predate this config; do not fail on them.
      reportUnusedDisableDirectives: 'off',
    },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      // ---- errors (blocking) ----
      'no-control-regex': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      }],
      'no-constant-condition': 'error',
      'no-dupe-keys': 'error',

      // ---- warnings (non-blocking for now) ----
      '@typescript-eslint/no-explicit-any': 'warn',

      // ---- off ----
      'no-console': 'off',

      // ---- recommended rules tuned so today's tree is clean (no warning flood) ----
      // Intentional BOMs / zero-width spaces live in comments, regexes and templates.
      'no-irregular-whitespace': ['error', { skipStrings: true, skipComments: true, skipRegExps: true, skipTemplates: true }],
      // `db && db.close()` style statements are idiomatic here.
      '@typescript-eslint/no-unused-expressions': ['error', { allowShortCircuit: true, allowTernary: true }],
      // `interface Foo extends Bar {}` is used as a named alias.
      '@typescript-eslint/no-empty-object-type': ['error', { allowInterfaces: 'with-single-extends' }],
      // Style, or new in ESLint 10's recommended set; not part of the F11
      // bug-catching baseline. Each can be phased in by its own PR.
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
      'prefer-const': 'off',
      'no-useless-escape': 'off',
    },
  },
  {
    // React only lives in the client. (The server has plain functions named
    // `use…`, which the hooks rule would misread as hooks.)
    files: ['client/src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['**/*.test.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    files: ['**/*.{mjs,js}'],
    languageOptions: { globals: nodeGlobals },
  },
);
