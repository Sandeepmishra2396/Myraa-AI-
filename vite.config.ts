import crypto from 'node:crypto';
import fs from 'node:fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

/**
 * Compute a deterministic content hash across the unhashed avatar MP4 files in
 * `public/assets` so production deployments automatically bust browser caches
 * whenever any avatar video is replaced.
 */
function computeAvatarAssetVersion(): string {
  const hash = crypto.createHash('sha256');
  const assetNames = ['idle.mp4', 'thinking.mp4', 'speaking.mp4'];
  let foundAny = false;
  for (const name of assetNames) {
    const filePath = path.resolve(__dirname, 'public', 'assets', name);
    if (fs.existsSync(filePath)) {
      foundAny = true;
      hash.update(name);
      hash.update(fs.readFileSync(filePath));
    }
  }
  return foundAny ? hash.digest('hex').slice(0, 12) : 'dev';
}

export default defineConfig(() => {
  const avatarAssetVersion = computeAvatarAssetVersion();
  return {
    plugins: [react(), tailwindcss()],
    define: {
      __MYRAA_AVATAR_VERSION__: JSON.stringify(avatarAssetVersion),
    },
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
      setupFiles: ["./tests/setup/vitest_offline_embeddings.ts"],
      exclude: [
        "**/node_modules/**",
        "**/dist/**",
        "tests/external/**",
        "tests/integration/live_duplex_gemini_audio.test.ts",
        "tests/integration/live_gemini_to_browser_chain.test.ts",
      ],
    },
  };
});
