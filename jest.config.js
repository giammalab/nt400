/**
 * The integration test battery only (see docs/integration-tests.md). Its
 * preparation (globalSetup / globalTeardown) works on the IBM i system
 * named by IBM_HOST: run it with `npm run test:integration`.
 */
/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  projects: [
    {
      displayName: 'integration',
      preset: 'ts-jest',
      testEnvironment: 'node',
      testMatch: ['**/*.test.ts'],
      transform: {
        '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
      },
      roots: ['<rootDir>/tests/integration'],
      globalSetup: '<rootDir>/tests/integration/support/global-setup.ts',
      globalTeardown: '<rootDir>/tests/integration/support/global-teardown.ts',
    },
  ],
};
