# V2 migration safety

## Branch and environment boundaries

- Development uses the Neon `v2` branch from the `Logged` project.
- Preview deployments use a `DATABASE_URL` that points only to the Neon `v2` branch.
- Production keeps the existing production `DATABASE_URL` until the v2 migration is explicitly approved.
- Never place the production database URL in a browser-visible `NEXT_PUBLIC_*` variable.

## Migration procedure

1. Start from the latest `main` branch and switch to `v2/all-languages`.
2. Confirm `.env.local` points to the Neon `v2` branch.
3. Generate SQL with `npx drizzle-kit generate`.
4. Review the generated SQL and migration metadata; stop for unintended drops, renames, or data loss.
5. Apply the migration to the preview branch with `npx drizzle-kit migrate`.
6. Run the smallest relevant application and ingestion checks against preview.
7. Record the migration version, preview test result, and rollback SQL in the change request.
8. Do not run v2 migrations against production without explicit approval.

## Rollback procedure

1. For a schema-only, non-destructive change, add a forward migration or execute the reviewed inverse SQL on the affected preview branch.
2. For destructive or uncertain migrations, restore Neon from the named snapshot instead of running ad hoc SQL.
3. Verify `/api/v1/logs` authentication and one-log ingestion after rollback.
4. Preserve migration files and migration metadata in Git for reproducibility.

## Production backup

Before any future destructive v2 migration:

- Create a named Neon snapshot of the `production` branch.
- Confirm the snapshot exists and record its snapshot ID.
- Pre-v2 production snapshot ID: `snap-purple-leaf-za15xqvi`.
- Verify preview migration success and v1 compatibility.
- Obtain explicit approval before applying or rolling forward the migration in production.
