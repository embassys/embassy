// The app's one data layer, on TanStack Query (D40): reads as queries in the
// app's query cache, which a route can load before its page renders, and
// saves that refresh the reads they change.
import { keepPreviousData, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { APIError } from "./api";
import { recordBrowserError } from "./diagnostics";

/** A query's key and how to load it. */
export interface Load<T> {
  queryKey: readonly unknown[];
  queryFn: () => Promise<T>;
  /** How long a loaded answer is fresh; the app's default is 30 seconds. */
  staleTime?: number;
}

export interface Loaded<T> {
  data: T | undefined;
  error: string;
  loading: boolean;
  reload: () => void;
}

const never = () => () => {};

/** False on the server and while the browser takes the page over; true after. */
function useStarted(): boolean {
  return useSyncExternalStore(
    never,
    () => true,
    () => false,
  );
}

/**
 * A read from the query cache, kept while a change refreshes it. Dates and
 * times are written in the visitor's own language and time zone, which the
 * server cannot know, so the data shows once the page has started in the
 * browser: at once, from what the route loaded on the server, with no
 * request of its own.
 */
export function useQueryLoad<T>(load: Load<T>): Loaded<T> {
  const started = useStarted();
  const query = useQuery({ ...load, placeholderData: keepPreviousData });
  useEffect(() => {
    if (query.error) recordBrowserError(query.error);
  }, [query.error]);
  // A lapsed session shows the sign-in screen instead of an error.
  const error =
    query.error && !(query.error instanceof APIError && query.error.status === 401) ? query.error.message : "";
  return {
    data: started ? query.data : undefined,
    error: started ? error : "",
    loading: !started || query.isPending || query.isFetching,
    reload: () => void query.refetch(),
  };
}

/**
 * A read of this component's own, loaded again when its inputs change or
 * after any change (`useSession().changed()`, which refreshes every read). A
 * newer load always wins, so a slow earlier response never overwrites a later
 * one.
 */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]): Loaded<T> {
  const id = useId();
  // Boxed, because a load may answer undefined ("nothing to read here") and
  // TanStack Query treats a query that resolves to undefined as failed.
  const loaded = useQueryLoad({ queryKey: ["load", id, ...deps], queryFn: async () => ({ value: await load() }), staleTime: 0 });
  return { ...loaded, data: loaded.data?.value };
}

export interface Action<A extends unknown[]> {
  /** Runs the save; true when it worked. A failure's message is in `error`. */
  run: (...args: A) => Promise<boolean>;
  busy: boolean;
  error: string;
  setError: (error: string) => void;
}

/**
 * A save: busy while it runs, its failure's message kept to show beside the
 * form, and the reads it changes (`invalidates`, query keys or their
 * beginnings) loaded again once it worked.
 */
export function useAction<A extends unknown[]>(
  save: (...args: A) => Promise<unknown>,
  { invalidates = [], onError }: { invalidates?: QueryKey[]; onError?: (error: unknown) => void } = {},
): Action<A> {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (...args: A) => {
    setBusy(true);
    setError("");
    try {
      await save(...args);
      await Promise.all(invalidates.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
      return true;
    } catch (failure) {
      recordBrowserError(failure);
      onError?.(failure);
      setError(failure instanceof Error ? failure.message : "Something went wrong.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, error, setError };
}
