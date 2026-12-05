import { DataSource } from 'typeorm';
import { dataSourceOptions } from '../src/database/data-source';
import { testDatabaseUrl } from './helpers';

/** Rebuilds the test schema from migrations, so the tests also prove the migrations work. */
export default async function globalSetup(): Promise<void> {
  const dataSource = await new DataSource(dataSourceOptions(testDatabaseUrl())).initialize();
  try {
    await dataSource.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await dataSource.runMigrations();
  } finally {
    await dataSource.destroy();
  }
}
