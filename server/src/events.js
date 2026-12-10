// In-process events: a service that changed something says so once, after its commit, and
// whoever listens (the revision counter today; notifications and learning in later phases) hears
// it. Background work has no HTTP response to count, so this is how clients learn about it.

/**
 * → { on(type, handler), emit(type, payload) }. Handlers run in the order registered,
 * synchronously, after the caller's commit. A handler that throws is logged by event type (never
 * with its message) and does not stop the others or the caller.
 */
export function createDispatcher({ log = console.warn } = {}) {
  const handlers = new Map();
  return {
    on(type, handler) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type).push(handler);
    },
    emit(type, payload) {
      for (const handler of handlers.get(type) ?? []) {
        try {
          handler(payload);
        } catch (e) {
          log(`event ${type} handler failed:`, e.name);
        }
      }
    },
  };
}
