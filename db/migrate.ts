import * as dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import fs from "fs";
import path from "path";
import { sql } from "drizzle-orm";

async function runMigrate() {
  console.log("⏳ Running database migration statements...");
  try {
    const { db } = await import("../lib/db");
    const migrationFiles = [
      "0003_chilly_typhoid_mary.sql",
      "v2/0016_flutterwave_billing.sql",
      "v2/0011_v1_durable_ingestion.sql",
      "v2/0012_v2_event_storage.sql",
      "v2/0013_v2_durable_batches.sql",
      "v2/0014_v2_idempotency.sql",
      "v2/0015_browser_ingestion_credentials.sql",
      "v2/0017_usd_billing.sql",
      "v2/0018_payment_refunds.sql",
    ];

    for (const migrationFile of migrationFiles) {
      const sqlPath = path.join(process.cwd(), "drizzle", migrationFile);
      const content = fs.readFileSync(sqlPath, "utf-8");
      const statements = content
        .split(/--> statement-breakpoint|;/)
        .map((s) => s.trim().replace(/;+$/, "").trim())
        .filter((s) => s.length > 0);

      console.log(`  Applying ${migrationFile}`);
      for (const stmt of statements) {
        let modifiedStmt = stmt.replace(/CREATE TABLE(?!\s+IF\s+NOT\s+EXISTS)/gi, "CREATE TABLE IF NOT EXISTS ");
        modifiedStmt = modifiedStmt.replace(/CREATE INDEX(?!\s+IF\s+NOT\s+EXISTS)/gi, "CREATE INDEX IF NOT EXISTS ");
        modifiedStmt = modifiedStmt.replace(/CREATE UNIQUE INDEX(?!\s+IF\s+NOT\s+EXISTS)/gi, "CREATE UNIQUE INDEX IF NOT EXISTS ");

        try {
          await db.execute(sql.raw(modifiedStmt));
          console.log("  ✓ Executed statement");
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const cause = err && typeof err === "object" && "cause" in err
            ? (err as { cause?: { code?: string } }).cause
            : undefined;
          if (
            msg.includes("already exists") ||
            msg.includes("duplicate key") ||
            msg.includes("42P07") ||
            msg.includes("42701") ||
            msg.includes("42710") ||
            cause?.code === "42P07" ||
            cause?.code === "42701" ||
            cause?.code === "42710"
          ) {
            console.log(`  ↷ Skipped (already exists): ${msg.split('\n')[0]}`);
          } else {
            console.error("  ❌ Statement error:", msg);
            throw err;
          }
        }
      }
    }

    console.log("✅ Migrations applied successfully!");
    process.exit(0);
  } catch (error) {
    console.error("❌ Migration script failed:", error);
    process.exit(1);
  }
}

runMigrate();
