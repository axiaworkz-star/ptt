import js from '@eslint/js';
import tsc from '@typescript-eslint/eslint-plugin';
import reactPlugin from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

export default [
  js.configs.recommended,
  ...tsc.configs['flat/recommended'],
  reactPlugin.configs.flat.recommended,
  reactHooks.configs.flat.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsc.parser,
      globals: globals.browser,
    },
    settings: {
      react: {
        version: '19.0.0',
      },
    },
    rules: {
      // React 19 uses the automatic JSX runtime — React import not required.
      'react/react-in-jsx-scope': 'off',
    },
  },
  {
    ignores: [
      'dist',
      'node_modules',
      'mobile',
      'target',
      '.git',
      'capacitor',
      '*.lock',
      'eslint.config.js',
    ],
  },
];
