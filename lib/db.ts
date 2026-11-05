import { Pool } from '@neondatabase/serverless';
import { neon } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import { drizzle as drizzleHttp } from 'drizzle-orm/neon-http';
import * as schema from '../db/schema';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not set');
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const db = drizzle({ client: pool, schema });

// Better Auth requests use stateless HTTP queries so they do not reuse stale
// WebSocket connections between serverless requests.
const sql = neon(process.env.DATABASE_URL);
export const authDb = drizzleHttp({ client: sql, schema });
