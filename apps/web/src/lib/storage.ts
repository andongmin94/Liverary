import { Debouncer } from "@tanstack/react-pacer";
import * as Equal from "effect/Equal";
import type { PersistStorage, StorageValue } from "zustand/middleware";

export interface StateStorage<R = unknown> {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: string) => R;
  removeItem: (name: string) => R;
}

/** "deferred" and "failed" both leave the value pending; only "failed" reached the writer. */
export type DeferredStorageFlush = "saved" | "deferred" | "failed";

export interface DeferredStorage<TValue> {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: TValue) => void;
  removeItem: (name: string) => void;
  /** Serialization defers by returning null; the writer fails by returning false. */
  flush: () => DeferredStorageFlush;
}

// Reading browser storage can throw when persistence is blocked. Node also exposes a
// process-wide localStorage that is unrelated to the user's browser.
export function browserStorage(): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function createMemoryStorage(): StateStorage {
  const store = new Map<string, string>();
  return {
    getItem: (name) => store.get(name) ?? null,
    setItem: (name, value) => {
      store.set(name, value);
    },
    removeItem: (name) => {
      store.delete(name);
    },
  };
}

function isStateStorage(
  storage: Partial<StateStorage> | null | undefined,
): storage is StateStorage {
  return (
    storage !== null &&
    storage !== undefined &&
    typeof storage.getItem === "function" &&
    typeof storage.setItem === "function" &&
    typeof storage.removeItem === "function"
  );
}

export function resolveStorage(storage: Partial<StateStorage> | null | undefined): StateStorage {
  if (!isStateStorage(storage)) return createMemoryStorage();
  const fallback = createMemoryStorage();
  const shadowedNames = new Set<string>();
  return {
    getItem: (name) => {
      if (shadowedNames.has(name)) return fallback.getItem(name);
      try {
        return storage.getItem(name);
      } catch {
        return fallback.getItem(name);
      }
    },
    setItem: (name, value) => {
      try {
        const result = storage.setItem(name, value);
        shadowedNames.delete(name);
        fallback.removeItem(name);
        return result;
      } catch {
        shadowedNames.add(name);
        fallback.setItem(name, value);
        return undefined;
      }
    },
    removeItem: (name) => {
      fallback.removeItem(name);
      try {
        const result = storage.removeItem(name);
        shadowedNames.delete(name);
        return result;
      } catch {
        shadowedNames.add(name);
        return undefined;
      }
    },
  };
}

export function createDeferredStorage<TValue>(
  baseStorage: Partial<StateStorage> | null | undefined,
  serialize: (value: TValue) => string | null,
  debounceMs: number = 300,
): DeferredStorage<TValue> {
  const resolvedStorage = resolveStorage(baseStorage);
  let pending: { name: string; value: TValue } | undefined;
  const writePending = (): DeferredStorageFlush => {
    if (!pending) return "saved";
    const text = serialize(pending.value);
    if (text === null) return "deferred";
    if (resolvedStorage.setItem(pending.name, text) === false) return "failed";
    pending = undefined;
    return "saved";
  };
  const debouncedSetItem = new Debouncer(writePending, { wait: debounceMs });

  return {
    getItem: (name) => resolvedStorage.getItem(name),
    setItem: (name, value) => {
      pending = { name, value };
      debouncedSetItem.maybeExecute();
    },
    removeItem: (name) => {
      debouncedSetItem.cancel();
      pending = undefined;
      resolvedStorage.removeItem(name);
    },
    flush: () => {
      debouncedSetItem.cancel();
      return writePending();
    },
  };
}

/** Applies only the entries `local` changed since `baseline` over what other tabs stored. */
export function mergeTabRecord<V>(
  stored: Readonly<Record<string, V>> | undefined,
  local: Readonly<Record<string, V>>,
  baseline: Readonly<Record<string, V>>,
  mergeChanged?: (
    value: V | undefined,
    previous: V | undefined,
    stored: V | undefined,
    key: string,
  ) => V | undefined,
): Record<string, V> {
  const merged = { ...stored };
  for (const key of new Set([...Object.keys(local), ...Object.keys(baseline)])) {
    if (Equal.equals(local[key], baseline[key])) continue;
    const value = local[key];
    const previous = baseline[key];
    const next = mergeChanged ? mergeChanged(value, previous, stored?.[key], key) : value;
    if (next === undefined) delete merged[key];
    else merged[key] = next;
  }
  return merged;
}

/** Keep independent additions and removals. A delayed update cannot restore a removed item. */
export function mergeTabItems<T extends { readonly id: string } | { readonly contextId: string }>(
  stored: readonly T[] = [],
  local: readonly T[] = [],
  baseline: readonly T[] = [],
): readonly T[] {
  if (Equal.equals(local, baseline)) return stored;
  if (Equal.equals(stored, baseline)) return local;
  const key = (item: T) => ("id" in item ? item.id : item.contextId);
  const before = new Map(baseline.map((item) => [key(item), item]));
  const merged = new Map(stored.map((item) => [key(item), item]));
  for (const item of local) {
    const id = key(item);
    const previous = before.get(id);
    if (!previous || (merged.has(id) && !Equal.equals(item, previous))) {
      merged.set(id, item);
    }
    before.delete(id);
  }
  for (const id of before.keys()) merged.delete(id);
  return [...merged.values()];
}

type RecordFields = Record<string, Record<string, unknown>>;

/** Local storage for a store of keyed records that keeps the entries other tabs saved. */
export function createTabMergedStorage(
  version: number,
  isCurrent: (state: RecordFields) => boolean,
): PersistStorage<RecordFields> & {
  /** Also drops an entry that only another tab saved, with the next write. */
  forget: (key: string) => void;
} {
  const memory = createMemoryStorage();
  const storage = () => (typeof window === "undefined" ? memory : window.localStorage);
  const parse = (text: unknown) => {
    if (text === null) return null;
    if (typeof text !== "string") throw new Error("Expected synchronous storage");
    const parsed = JSON.parse(text) as StorageValue<RecordFields>;
    const savedVersion = parsed?.version;
    if (
      savedVersion === undefined ||
      !Number.isInteger(savedVersion) ||
      savedVersion < 0 ||
      savedVersion > version ||
      !parsed.state ||
      typeof parsed.state !== "object" ||
      Array.isArray(parsed.state) ||
      (savedVersion === version && !isCurrent(parsed.state))
    ) {
      throw new Error("Unsupported storage format");
    }
    return parsed;
  };
  /** This tab's own state as of its last read or write; entries it still matches were not edited here. */
  let baseline: StorageValue<RecordFields> | null = null;
  let lastWrite: { text: string; value: StorageValue<RecordFields> } | null = null;
  const forgotten = new Set<string>();

  const readStored = (text: unknown) =>
    lastWrite && text === lastWrite.text ? lastWrite.value : parse(text);

  return {
    getItem: (name) => {
      baseline = null;
      try {
        return (baseline = parse(storage().getItem(name)));
      } catch {
        // Keep unreadable data out of migration. Each write checks storage again.
        return null;
      }
    },
    setItem: (name, value) => {
      if (forgotten.size === 0 && baseline && Equal.equals(baseline, value)) return;
      try {
        // A failed read or write leaves the baseline alone, so the next change saves this one too.
        const stored = readStored(storage().getItem(name));
        const state: RecordFields = { ...value.state };
        if (stored && stored.version === value.version) {
          for (const [field, local] of Object.entries(value.state)) {
            state[field] = mergeTabRecord(stored.state[field], local, baseline?.state[field] ?? {});
            for (const key of forgotten) delete state[field][key];
          }
        }
        const merged = { ...value, state };
        const text = JSON.stringify(merged);
        storage().setItem(name, text);
        lastWrite = { text, value: merged };
        baseline = value;
        forgotten.clear();
      } catch {}
    },
    removeItem: (name) => {
      baseline = null;
      try {
        storage().removeItem(name);
      } catch {}
    },
    forget: (key) => void forgotten.add(key),
  };
}
