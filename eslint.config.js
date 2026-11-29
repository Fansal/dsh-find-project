import js from '@eslint/js'
import globals from 'globals'

// dsh-find-project lint rules. The codebase is plain ESM (+ one browser
// client bundle) with no TypeScript, so the recommended set plus a few
// pragmatic relaxations is all we need.
export default [
  {
    ignores: ['test/fixtures/**', 'scripts/**', 'node_modules/**'],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.commonjs,
      },
    },
    rules: {
      // test files build fakes whose params are positional-only; swallowed
      // errors are a deliberate pattern in the fallback paths
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
    },
  },
]
