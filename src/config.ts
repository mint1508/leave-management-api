export const APP_CONFIG = Symbol('APP_CONFIG');

export interface AppConfig {
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  jwtTtlSeconds: number;
  kafka: { brokers: string[]; topic: string; clientId: string };
  outboxPollMs: number;
  /** Off for instances that shouldn't publish (all but one, if strict ordering matters) and in tests. */
  outboxRelayEnabled: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`Missing required environment variable ${name}`);
    return value;
  };

  return {
    port: Number(env.PORT ?? 3000),
    databaseUrl: required('DATABASE_URL'),
    jwtSecret: required('JWT_SECRET'),
    jwtTtlSeconds: Number(env.JWT_TTL_SECONDS ?? 3600),
    kafka: {
      brokers: (env.KAFKA_BROKERS ?? '').split(',').map((b) => b.trim()).filter(Boolean),
      topic: env.KAFKA_TOPIC ?? 'leave-requests.v1',
      clientId: env.KAFKA_CLIENT_ID ?? 'leave-management-api',
    },
    outboxPollMs: Number(env.OUTBOX_POLL_MS ?? 1000),
    outboxRelayEnabled: env.OUTBOX_RELAY_ENABLED !== 'false',
  };
}
