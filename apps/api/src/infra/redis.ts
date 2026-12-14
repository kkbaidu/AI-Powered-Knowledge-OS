import { Redis } from "ioredis";
import type { Config } from "../config.js";

// How every Redis client connects: the shared client below and each BullMQ queue and
// worker. One place, so TLS cannot be on for some connections and off for others.
export function redisConnection(cfg: Config["redis"]) {
  return {
    host: cfg.host,
    port: cfg.port,
    ...(cfg.password ? { password: cfg.password } : {}),
    ...(cfg.tls ? { tls: {} } : {}),
  };
}

export function createRedisClient(cfg: Config["redis"]): Redis {
  return new Redis({ ...redisConnection(cfg), maxRetriesPerRequest: 3 });
}