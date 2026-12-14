import { config } from "../config.js";
import { logger } from "../logger.js";
import { createPostgresPool } from "../infra/postgres.js";
import { createDb } from "./client.js";
import { syncDefaultRoles } from "./provision-roles.js";
import { seedPermissions } from "./seed-permissions.js";

// Seeds the global permission catalogue. Default roles are copied into each organization
// when it is created (provisionDefaultRoles); here, existing ones only gain new permissions.
async function main() {
  const pool = createPostgresPool(config.postgres);

  try {
    const count = await seedPermissions(createDb(pool));
    logger.info(`Seeded ${count} permissions`);
    logger.info(`Default roles up to date in ${await syncDefaultRoles(createDb(pool))} organizations`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  logger.error(err, "Seed failed");
  process.exit(1);
});
