import type { Firestore, Transaction } from 'firebase-admin/firestore';

/** True for the result of a query read (`tx.get(query)`), false for a document or `getAll` read. */
export const isQuerySnapshot = (snapshot: unknown): boolean => typeof snapshot === 'object' && snapshot !== null && 'docs' in snapshot;

/** A one-shot gate: `reached` resolves when the code under test arrives at it; it then waits until `release()`. */
export function oneShotGate() {
  let release!: () => void;
  let reach!: () => void;
  const released = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (reach = r));
  let used = false;
  return {
    reached,
    release,
    /** Resolves at once for every call but the first. */
    async pass(): Promise<void> {
      if (used) return;
      used = true;
      reach();
      await released;
    },
  };
}

export interface TransactionHooks {
  /** Runs after a `tx.get` has returned its snapshot, before the callback sees it. */
  afterGet?: (target: unknown, snapshot: unknown) => Promise<void>;
  /** Runs when the callback stages a `tx.create`, before it is staged; may throw. */
  onCreate?: (ref: { path: string }) => void;
}

/**
 * The same Firestore, but every transaction callback sees a transaction whose reads and creates call the
 * hooks. Lets a test stop a transaction after it has read, do something else, and let it go on.
 */
export function withTransactionHooks(db: Firestore, hooks: TransactionHooks): Firestore {
  const wrapTx = (tx: Transaction): Transaction =>
    new Proxy(tx, {
      get(target, prop) {
        if (prop === 'get' || prop === 'getAll') {
          return async (...args: unknown[]) => {
            const snapshot = await (target[prop] as (...a: unknown[]) => Promise<unknown>).apply(target, args);
            await hooks.afterGet?.(args[0], snapshot);
            return snapshot;
          };
        }
        if (prop === 'create') {
          return (ref: { path: string }, data: unknown) => {
            hooks.onCreate?.(ref);
            return (target.create as (...a: unknown[]) => Transaction)(ref, data);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'runTransaction') {
        return (fn: (tx: Transaction) => Promise<unknown>, options?: unknown) => (target.runTransaction as (...a: unknown[]) => Promise<unknown>)((tx: Transaction) => fn(wrapTx(tx)), options);
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
