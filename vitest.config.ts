import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.d.ts',
        // Browser half: runs in the shell, not in Node. It is verified by
        // test/unit/client-lint.test.ts (bundle shape, size budget, no timers)
        // and by the settings page in a real session.
        'src/client/**',
      ],
      // Enforce the TypeScript budgets in docs/TEST-PLAN.md. `pnpm coverage`
      // fails when a regression drops below any of these thresholds.
      thresholds: {
        lines: 85,
        branches: 80,
        functions: 85,
        statements: 85,
      },
    },
  },
})
