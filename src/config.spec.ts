import { loadConfig } from './config';

describe('loadConfig', () => {
  const env = { DATABASE_URL: 'postgres://localhost/leave', JWT_SECRET: 'a-long-random-value-from-a-secret-store' };

  it('reads a minimal environment', () => {
    expect(loadConfig(env)).toMatchObject({ port: 3000, jwtSecret: env.JWT_SECRET, kafka: { brokers: [] }, outboxRelayEnabled: true });
  });

  it('refuses the demo JWT secret unless a local demo says so explicitly', () => {
    const demo = { ...env, JWT_SECRET: 'local-demo-secret-not-for-production' };
    expect(() => loadConfig(demo)).toThrow(/published demo value/);
    expect(loadConfig({ ...demo, ALLOW_DEMO_JWT_SECRET: 'true' }).jwtSecret).toBe(demo.JWT_SECRET);
  });

  it('requires a JWT secret', () => {
    expect(() => loadConfig({ ...env, JWT_SECRET: '' })).toThrow(/JWT_SECRET/);
  });
});
