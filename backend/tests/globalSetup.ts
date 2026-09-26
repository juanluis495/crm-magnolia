import pg from 'pg';
import { applyTestEnv } from './testEnv.js';

export default async function setup() {
  const adminUrl = applyTestEnv();
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS magnolia_test WITH (FORCE)');
  await admin.query('CREATE DATABASE magnolia_test');
  await admin.end();

  const { migrate } = await import('../src/db/migrate.js');
  await migrate(process.env.DATABASE_URL);
}
