import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    environmentOptions: {
      jsdom: {
        runScripts: 'dangerously',
        resources: 'usable',
      },
    },
    testTimeout: 15000,
    include: ['tests/**/*.test.*', 'tests/**/test_*.js'],
    // The ER-010B standalone Node runner scripts are executed with `node`,
    // not Vitest. Exclude only those four files by their exact paths.
    exclude: [
      ...configDefaults.exclude,
      'tests/test_er010b_output.js',
      'tests/test_er010b_performance_gates.js',
      'tests/test_er010b_preflight.js',
      'tests/test_er010b_run.js',
    ],
  },
});