import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig({
  plugins: [
    react(),
    tsconfigPaths({ projects: ["./tsconfig.json", "./tsconfig.test.json"] }),
  ],
  test: {
    environment: "node",
    globals: true,
    setupFiles: ["./tests/setup.ts"],
    exclude: ["node_modules/**", ".next/**", ".claude/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "html"],
      // Count every server file, including ones no test imports yet.
      include: ["app/api/**/*.ts", "lib/**/*.ts"],
      exclude: [
        "lib/hooks/**", // client-side React hooks
        "tests/**",
        "**/*.config.*",
        "**/sentry.*.config.*",
      ],
      thresholds: {
        // Floor for all server code. Raise it as tests are added; never lower it.
        lines: 32,
        functions: 28,
        branches: 28,
        statements: 31,
        // Wardrobe data, uploads and payments are held to a higher bar.
        "app/api/{clothes,outfits,upload,checkout,webhooks/stripe}/**/route.ts":
          {
            lines: 70,
            functions: 70,
            branches: 60,
            statements: 70,
          },
      },
    },
  },
});
