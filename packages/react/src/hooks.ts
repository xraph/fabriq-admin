import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import type {
  Command,
  CommandResult,
  ContextPack,
  FabriqClient,
  LiveSnapshot,
  LiveSubscription,
  OptimisticMutation,
  RecallRequest,
  SubscribeOptions,
} from "@fabriq-ai/client";

interface ExternalStore<TState> {
  getSnapshot(): TState;
  getServerSnapshot(): TState;
  subscribe(listener: () => void): () => void;
  setState(next: TState): void;
}

function createExternalStore<TState>(initial: TState): ExternalStore<TState> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    getServerSnapshot: () => initial,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setState: (next) => {
      state = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

export interface UseLiveQueryResult<T = Record<string, unknown>> extends LiveSnapshot<T> {
  reconnect: () => Promise<void>;
  applyOptimistic: (mutation: OptimisticMutation<T>) => void;
  confirm: (aggId: string, confirmedVersion: number) => void;
  reject: (mutationId: string) => void;
}

/**
 * Subscribes to a Fabriq LiveQuery stream using `useSyncExternalStore`.
 * Connects inside `useEffect` so SSR and React StrictMode remounts are safe.
 */
export function useLiveQuery<T = Record<string, unknown>>(
  client: FabriqClient,
  options: SubscribeOptions<T>,
): UseLiveQueryResult<T> {
  const key = useMemo(
    () =>
      JSON.stringify({
        path: options.path ?? "/api/v1/live",
        body: options.body ?? null,
        cacheKey: options.cacheKey ?? null,
        lastEventId: options.lastEventId ?? null,
      }),
    [options.path, options.body, options.cacheKey, options.lastEventId],
  );

  const optionsRef = useRef<SubscribeOptions<T>>(options);
  optionsRef.current = options;

  const initialSnapshot = useMemo<LiveSnapshot<T>>(
    () => ({
      rows: options.initialRows ?? [],
      lastEventId: options.lastEventId ?? null,
      bookmark: client.bookmark,
      status: "idle",
      error: null,
      pendingCount: 0,
      fromCache: false,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, key],
  );

  const store = useMemo(() => createExternalStore<LiveSnapshot<T>>(initialSnapshot), [initialSnapshot]);
  const subRef = useRef<LiveSubscription<T> | null>(null);

  useEffect(() => {
    const sub = client.subscribe<T>(optionsRef.current);
    subRef.current = sub;
    store.setState(sub.getSnapshot());
    const unsub = sub.subscribe(() => {
      store.setState(sub.getSnapshot());
    });
    return () => {
      unsub();
      sub.close();
      if (subRef.current === sub) {
        subRef.current = null;
      }
    };
  }, [client, key, store]);

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);

  const reconnect = useCallback(async () => {
    if (subRef.current) {
      await subRef.current.reconnect();
    }
  }, []);

  const applyOptimistic = useCallback((mutation: OptimisticMutation<T>) => {
    subRef.current?.applyOptimistic(mutation);
  }, []);

  const confirm = useCallback((aggId: string, confirmedVersion: number) => {
    subRef.current?.confirm(aggId, confirmedVersion);
  }, []);

  const reject = useCallback((mutationId: string) => {
    subRef.current?.reject(mutationId);
  }, []);

  return {
    ...snapshot,
    reconnect,
    applyOptimistic,
    confirm,
    reject,
  };
}

export interface CommandState {
  data: CommandResult | null;
  error: Error | null;
  isPending: boolean;
  bookmark: string | null;
}

export interface UseCommandOptions {
  onSuccess?: (result: CommandResult) => void;
  onError?: (error: Error) => void;
}

export interface UseCommandResult<TPayload = Record<string, unknown>> extends CommandState {
  execute: (command: Command<TPayload>) => Promise<CommandResult>;
  reset: () => void;
}

const INITIAL_COMMAND_STATE: CommandState = {
  data: null,
  error: null,
  isPending: false,
  bookmark: null,
};

/**
 * Executes Fabriq write commands and publishes state via `useSyncExternalStore`.
 */
export function useCommand<TPayload = Record<string, unknown>>(
  client: FabriqClient,
  options?: UseCommandOptions,
): UseCommandResult<TPayload> {
  const storeRef = useRef<ExternalStore<CommandState> | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createExternalStore<CommandState>(INITIAL_COMMAND_STATE);
  }
  const store = storeRef.current;
  const optionsRef = useRef<UseCommandOptions | undefined>(options);
  optionsRef.current = options;

  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);

  const execute = useCallback(
    async (command: Command<TPayload>): Promise<CommandResult> => {
      store.setState({
        ...store.getSnapshot(),
        isPending: true,
        error: null,
      });
      try {
        const result = await client.exec(command);
        store.setState({
          data: result,
          error: null,
          isPending: false,
          bookmark: result.bookmark || client.bookmark,
        });
        optionsRef.current?.onSuccess?.(result);
        return result;
      } catch (err) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        store.setState({
          ...store.getSnapshot(),
          error: normalized,
          isPending: false,
        });
        optionsRef.current?.onError?.(normalized);
        throw normalized;
      }
    },
    [client, store],
  );

  const reset = useCallback(() => {
    store.setState(INITIAL_COMMAND_STATE);
  }, [store]);

  return {
    ...state,
    execute,
    reset,
  };
}

export interface RecallState<T = Record<string, unknown>> {
  data: ContextPack<T> | null;
  error: Error | null;
  isPending: boolean;
}

export interface UseRecallOptions {
  enabled?: boolean;
}

export interface UseRecallResult<T = Record<string, unknown>> extends RecallState<T> {
  refetch: () => Promise<ContextPack<T>>;
}

/**
 * Runs hybrid Fabriq recall and exposes tearing-safe state via `useSyncExternalStore`.
 */
export function useRecall<T = Record<string, unknown>>(
  client: FabriqClient,
  request: RecallRequest,
  options?: UseRecallOptions,
): UseRecallResult<T> {
  const enabled = options?.enabled ?? true;
  const requestKey = useMemo(() => JSON.stringify(request), [request]);
  const requestRef = useRef<RecallRequest>(request);
  requestRef.current = request;

  const storeRef = useRef<ExternalStore<RecallState<T>> | null>(null);
  if (storeRef.current === null) {
    storeRef.current = createExternalStore<RecallState<T>>({
      data: null,
      error: null,
      isPending: false,
    });
  }
  const store = storeRef.current;
  const seqRef = useRef(0);

  const refetch = useCallback(async (): Promise<ContextPack<T>> => {
    const seq = ++seqRef.current;
    store.setState({
      ...store.getSnapshot(),
      isPending: true,
      error: null,
    });
    try {
      const pack = await client.recall<T>(requestRef.current);
      if (seq === seqRef.current) {
        store.setState({
          data: pack,
          error: null,
          isPending: false,
        });
      }
      return pack;
    } catch (err) {
      const normalized = err instanceof Error ? err : new Error(String(err));
      if (seq === seqRef.current) {
        store.setState({
          ...store.getSnapshot(),
          error: normalized,
          isPending: false,
        });
      }
      throw normalized;
    }
  }, [client, store]);

  useEffect(() => {
    if (!enabled || !requestRef.current.query) return;
    void refetch().catch(() => {
      // Error state is stored in the external store for subscribers.
    });
    return () => {
      seqRef.current += 1;
    };
  }, [enabled, requestKey, refetch]);

  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);

  return {
    ...state,
    refetch,
  };
}
