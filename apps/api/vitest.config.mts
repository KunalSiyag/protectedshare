import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const source = (path: string) => fileURLToPath(new URL(`../../packages/${path}`, import.meta.url));

// Each test file starts the API Worker in a local workerd through wrangler's test harness
// (test/helpers.ts), so these run in Node and need no Cloudflare account. The aliases match the
// tsconfig paths, so tests that import from src don't need the packages built first.
export default defineConfig({
  resolve: {
    alias: {
      "@protectedshare/contracts/constants": source("contracts/src/constants.ts"),
      "@protectedshare/contracts": source("contracts/src/index.ts"),
      "@protectedshare/crypto": source("crypto/src/index.ts"),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
