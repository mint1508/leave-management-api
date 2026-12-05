/** Integration tests: real Postgres (DATABASE_URL), Kafka replaced by an in-memory publisher. */
module.exports = {
  testEnvironment: 'node',
  rootDir: '.',
  testRegex: '\\.e2e-spec\\.ts$',
  transform: { '^.+\\.ts$': 'ts-jest' },
  globalSetup: '<rootDir>/global-setup.ts',
  testTimeout: 20000,
};
