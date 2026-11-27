/**
 * `Storage.atomic` for code given only the stores (tests, a caller without a
 * `Storage`): the same writes, run one after another through the stores'
 * own operations. Not atomic: a later write that fails leaves the earlier
 * ones standing, as every change was before `atomic`. A write that answers
 * null skips the rest and answers null, as `atomic` does.
 */
import type {
  ActionStore,
  Atomic,
  AtomicWrites,
  AuditStore,
  PermissionStore,
  Write,
} from '@embassys/storage';

type Stores = {
  permissions: PermissionStore;
  actions: ActionStore;
  audit?: AuditStore | undefined;
};

/** Builds writes that name their operation and arguments, for `sequentialAtomic` to run. */
function recorder(store: string): never {
  return new Proxy(
    {},
    {
      get:
        (_, op) =>
        (...args: unknown[]) => ({ name: `${store}.${String(op)}`, args }),
    },
  ) as never;
}

const RECORDING: AtomicWrites = {
  permissions: recorder('permissions'),
  actions: recorder('actions'),
  audit: recorder('audit'),
};

export function sequentialAtomic(stores: Stores): Atomic {
  const atomic = async (build: (tx: AtomicWrites) => readonly Write<unknown>[]) => {
    const answers: unknown[] = [];
    for (const write of build(RECORDING)) {
      const [store, op] = write.name.split('.') as [keyof Stores, string];
      const target = stores[store] as unknown as
        | Record<string, (...args: unknown[]) => Promise<unknown>>
        | undefined;
      // Without an audit store, its events are not written, as before.
      if (!target) {
        answers.push(undefined);
        continue;
      }
      const answer = await target[op]!.apply(target, [...write.args]);
      if (answer === null) return null;
      answers.push(answer);
    }
    return answers;
  };
  return { atomic } as Atomic;
}
