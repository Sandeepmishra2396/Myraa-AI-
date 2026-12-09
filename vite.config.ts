import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
        '@backend': path.resolve(__dirname, 'backend'),
        '@frontend': path.resolve(__dirname, 'frontend'),
        '@platform': path.resolve(__dirname, 'platform'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {
        ignored: [
          '**/logs/**',
          '**/desktop_agent/**',
          '**/Desktop/**',
          '**/Downloads/**',
          '**/data/**',
          '**/test-artifacts/**',
          '**/*.json',
          '**/*.log',
          '**/*.txt',
          '**/*.pyc',
          '**/scratch/**',
        ],
      },
    },
    test: {
      fileParallelism: false,
      testTimeout: 15000,
      exclude: ["**/node_modules/**", "**/dist/**", "tests/external/**"],
    },
  };
});
