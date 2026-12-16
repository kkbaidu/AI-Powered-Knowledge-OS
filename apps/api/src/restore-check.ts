import { config } from "./config.js";
import { createDb } from "./db/client.js";
import { createPostgresPool } from "./infra/postgres.js";
import { logger } from "./logger.js";
import { collectFacts, collectRestoredFacts, compareRestore } from "./restore/restoreCheck.js";

// The restore drill's check (ADR-033), run as a one-off task by deploy/restore-drill.sh.
// POSTGRES_HOST points at the restored copy; RESTORE_SOURCE_HOST at the database it was
// restored from. Same credentials: a restore keeps the source's users and passwords.
// Reads only, on both sides. Exits 1 if the restored copy is not whole.

async function main() {
  const check = config.restoreCheck;
  if (!check) throw new Error("RESTORE_SOURCE_HOST and RESTORE_POINT are required");

  const restoredPool = createPostgresPool(config.postgres);
  const sourcePool = createPostgresPool({ ...config.postgres, host: check.sourceHost });
  try {
    const restored = await collectRestoredFacts(createDb(restoredPool), check.point);
    const source = await collectFacts(createDb(sourcePool), check.point);
    const verdict = compareRestore(source, restored);
    for (const line of verdict.report) logger.info(line);
    if (!verdict.ok) {
      for (const problem of verdict.problems) logger.error(problem);
      process.exitCode = 1;
      return;
    }
    logger.info(`Restore verified at ${check.point.toISOString()}`);
  } finally {
    await Promise.all([restoredPool.end(), sourcePool.end()]);
  }
}

main().catch((err) => {
  logger.error(err, "Restore check failed");
  process.exit(1);
});
