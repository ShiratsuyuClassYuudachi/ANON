import { defineConfig } from 'vitest/config';

const financeWithoutDatabase = ['tests/finance-kernel.test.ts', 'tests/finance-demo.test.ts'];

export default defineConfig({
  test: {
    maxWorkers: 1,
    fileParallelism: false,
    projects: [
      {
        test: {
          name: 'backend',
          include: ['tests/**/*.test.ts'],
          exclude: financeWithoutDatabase,
          setupFiles: ['tests/setup.ts'],
          environment: 'node',
          testTimeout: 60000,
          hookTimeout: 60000,
          env: { JWT_SECRET: 'test-secret', NODE_ENV: 'test' },
          pool: 'forks',
        },
      },
      { test: { name: 'finance-pure', include: financeWithoutDatabase, environment: 'node' } },
    ],
  },
});
