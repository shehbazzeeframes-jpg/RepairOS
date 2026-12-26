import js from '@eslint/js';
import nextPlugin from '@next/eslint-plugin-next';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '.next/**',
      '.next-e2e/**',
      '.next-loadtest/**',
      '.next-real/**',
      'node_modules/**',
      'next-env.d.ts',
      'astryx-themes.js',
      'theme.template.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,mjs}'],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    plugins: { '@next/next': nextPlugin, 'react-hooks': reactHooks },
    rules: {
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs['core-web-vitals'].rules,
      ...reactHooks.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      // Astryx only: no other UI kits or CSS frameworks in the web app.
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@astryxdesign/core/Toast',
              importNames: ['useToast'],
              message: "Use useToast from '@/lib/toast' (it shows 503 busy toasts as one non-destructive notice).",
            },
          ],
          patterns: [
            {
              group: [
                '@mui/*',
                '@chakra-ui/*',
                'antd',
                '@radix-ui/*',
                '@headlessui/*',
                'tailwindcss',
              ],
              message: 'Astryx is the only UI library.',
            },
          ],
        },
      ],
    },
  },
);
