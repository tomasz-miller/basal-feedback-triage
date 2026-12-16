// eslint.config.ts would need the optional `jiti` peer of eslint (ESLint docs, "TypeScript Configuration Files"),
// so the config stays plain ESM JavaScript instead of adding a dependency.
import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'

export default defineConfig(
  { ignores: ['dist/'] },
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  // This config file is JavaScript and is not part of any tsconfig project.
  { files: ['**/*.mjs'], extends: [tseslint.configs.disableTypeChecked] },
  {
    files: ['presentation/**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { sourceType: 'script', globals: { window: 'readonly', document: 'readonly', location: 'readonly', history: 'readonly', CustomEvent: 'readonly', matchMedia: 'readonly' } },
  },
)
