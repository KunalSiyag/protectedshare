import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const source = (path: string) => fileURLToPath(new URL(`../../packages/${path}`, import.meta.url));

// Unit tests for lib/ in Node, with fetch and XMLHttpRequest stubbed per test. The aliases match
// the tsconfig paths, so the workspace packages don't need building first.
export default defineConfig({
  resolve: {
    alias: {
      "@protectedshare/contracts/constants": source("contracts/src/constants.ts"),
      "@protectedshare/contracts": source("contracts/src/index.ts"),
      "@protectedshare/crypto": source("crypto/src/index.ts"),
    },
  },
  test: {
    include: ["lib/**/*.test.ts"],
  },
});
