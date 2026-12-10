import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
      "@backend": path.resolve(__dirname, "backend"),
      "@frontend": path.resolve(__dirname, "frontend"),
      "@platform": path.resolve(__dirname, "platform"),
    },
  },
  test: {
    include: [
      "tests/external/**/*.external.test.ts",
      "tests/integration/live_duplex_gemini_audio.test.ts",
      "tests/integration/live_gemini_to_browser_chain.test.ts",
    ],
    fileParallelism: false,
    testTimeout: 60000,
  },
});
