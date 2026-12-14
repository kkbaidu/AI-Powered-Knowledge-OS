import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { config } from "./config.js";
import { createDb } from "./db/client.js";
import { syncDefaultRoles } from "./db/provision-roles.js";
import { seedPermissions } from "./db/seed-permissions.js";
import { createPostgresPool } from "./infra/postgres.js";
import { createS3Storage } from "./infra/storage.js";
import { logger } from "./logger.js";

// The release step: everything that must happen once per deploy, before the new version
// takes traffic. Runs to completion and exits; the API and worker wait for it (ADR-024).
// Each part is safe to repeat, so running it on every deploy is the normal case.
//
// Migrations run here, not when the API boots: with several API instances starting at
// once, each would try to migrate, and a slow migration would fail their health checks.

// apps/api/drizzle, from src/ in development and from dist/ in the image.
const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");

async function main() {
  const pool = createPostgresPool(config.postgres);
  try {
    const db = createDb(pool);
    // The same table drizzle-kit uses (drizzle.__drizzle_migrations), so a database
    // migrated in development is recognised and only new migrations run.
    await migrate(db, { migrationsFolder });
    logger.info("Migrations applied");
    logger.info(`Seeded ${await seedPermissions(db)} permissions`);
    logger.info(`Default roles up to date in ${await syncDefaultRoles(db)} organizations`);
  } finally {
    await pool.end();
  }
  // On AWS the infrastructure owns the bucket (and its encryption and access rules).
  if (config.storage.kind === "minio") {
    await createS3Storage(config.storage).createBucket();
    logger.info(`Bucket ready: ${config.storage.bucket}`);
  }
}

main().catch((err) => {
  logger.error(err, "Release failed");
  process.exit(1);
});
