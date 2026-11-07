import { neon, neonConfig, Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import { drizzle as drizzleHttp } from 'drizzle-orm/neon-http';
import * as schema from '../db/schema';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not set');
}

function isReadOnlyQuery(body: BodyInit | null | undefined): boolean {
  if (typeof body !== 'string') {
    return false;
  }

  try {
    const payload: unknown = JSON.parse(body);
    if (typeof payload !== 'object' || payload === null) {
      return false;
    }

    const queries = 'queries' in payload && Array.isArray(payload.queries)
      ? payload.queries
      : [payload];

    return queries.length > 0 && queries.every((query) => (
      typeof query === 'object' &&
      query !== null &&
      'query' in query &&
      typeof query.query === 'string' &&
      /^\s*SELECT\b/i.test(query.query)
    ));
  } catch {
    return false;
  }
}

neonConfig.poolQueryViaFetch = true;
neonConfig.fetchFunction = async (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => {
  if (!isReadOnlyQuery(init?.body)) {
    return fetch(input, init);
  }

  try {
    return await fetch(input, init);
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
    return fetch(input, init);
  }
};

// Ordinary queries use Neon HTTP; Drizzle transactions still use a pooled connection.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const db = drizzle({ client: pool, schema });

// Better Auth also uses stateless HTTP queries.
const sql = neon(process.env.DATABASE_URL);
export const authDb = drizzleHttp({ client: sql, schema });
