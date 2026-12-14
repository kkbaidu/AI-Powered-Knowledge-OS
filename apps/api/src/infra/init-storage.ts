import { config } from "../config.js";
import { logger } from "../logger.js";
import { createS3Storage } from "./storage.js";

// Creates the document bucket. A setup step like migrations, so the API does not need
// storage to be up in order to start. Safe to run again.
createS3Storage(config.storage)
  .createBucket()
  .then(() => logger.info(`Bucket ready: ${config.storage.bucket}`))
  .catch((err) => {
    logger.error(err, "Creating the bucket failed");
    process.exit(1);
  });
