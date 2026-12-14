import { AsyncLocalStorage } from "node:async_hooks";

// Where a change came from, without passing it through every service: set once per
// request (http/middleware/auditContext.ts) and read when an event is written. Who made
// the change is not here: services pass the actor explicitly, as they always have.
export interface RequestOrigin {
  ip: string | null;
  requestId: string | null;
}

const storage = new AsyncLocalStorage<RequestOrigin>();

export function withRequestOrigin<T>(origin: RequestOrigin, fn: () => T): T {
  return storage.run(origin, fn);
}

// Outside a request (the worker, a script) there is no origin to record.
export function currentRequestOrigin(): RequestOrigin {
  return storage.getStore() ?? { ip: null, requestId: null };
}
