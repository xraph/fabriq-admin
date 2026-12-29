import type {
  Command,
  CommandResult,
  ContextPack,
  FabriqClient,
  LiveSnapshot,
  LiveSubscription,
  OptimisticMutation,
  RecallRequest,
  RegroundDelta,
  RegroundRequest,
  SubscribeOptions,
} from "@fabriq-ai/client";

export interface ExternalStore<TState> {
  getSnapshot(): TState;
  getServerSnapshot(): TState;
  subscribe(listener: () => void): () => void;
  setState(next: TState): void;
}

/** Minimal tearing-safe external store backing React's `useSyncExternalStore`. */
export function createExternalStore<TState>(initial: TState): ExternalStore<TState> {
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

export interface CommandState {
  data: CommandResult | null;
  error: Error | null;
  isPending: boolean;
  bookmark: string | null;
}

export interface CommandControllerCallbacks {
  onSuccess?: (result: CommandResult) => void;
  onError?: (error: Error) => void;
}

export const INITIAL_COMMAND_STATE: CommandState = {
  data: null,
  error: null,
  isPending: false,
  bookmark: null,
};

/** Framework-agnostic controller for executing Fabriq write commands. */
export function createCommandController<TPayload = Record<string, unknown>>(
  client: Pick<FabriqClient, "exec" | "bookmark">,
  getCallbacks: () => CommandControllerCallbacks | undefined = () => undefined,
) {
  const store = createExternalStore<CommandState>(INITIAL_COMMAND_STATE);

  const execute = async (command: Command<TPayload>): Promise<CommandResult> => {
    store.setState({ ...store.getSnapshot(), isPending: true, error: null });
    try {
      const result = await client.exec(command);
      store.setState({
        data: result,
        error: null,
        isPending: false,
        bookmark: result.bookmark || client.bookmark,
      });
      getCallbacks()?.onSuccess?.(result);
      return result;
    } catch (err) {
      const normalized = err instanceof Error ? err : new Error(String(err));
      store.setState({ ...store.getSnapshot(), error: normalized, isPending: false });
      getCallbacks()?.onError?.(normalized);
      throw normalized;
    }
  };

  const reset = () => {
    store.setState(INITIAL_COMMAND_STATE);
  };

  return { store, execute, reset };
}

export interface RecallState<T = Record<string, unknown>> {
  data: ContextPack<T> | null;
  error: Error | null;
  isPending: boolean;
}

/**
 * Framework-agnostic controller for hybrid Fabriq recall with stale-response
 * sequence guarding so out-of-order responses never overwrite newer state.
 */
export function createRecallController<T = Record<string, unknown>>(
  client: Pick<FabriqClient, "recall">,
  getRequest: () => RecallRequest,
) {
  const store = createExternalStore<RecallState<T>>({
    data: null,
    error: null,
    isPending: false,
  });
  let seq = 0;

  const refetch = async (): Promise<ContextPack<T>> => {
    const currentSeq = ++seq;
    store.setState({ ...store.getSnapshot(), isPending: true, error: null });
    try {
      const pack = await client.recall<T>(getRequest());
      if (currentSeq === seq) {
        store.setState({ data: pack, error: null, isPending: false });
      }
      return pack;
    } catch (err) {
      const normalized = err instanceof Error ? err : new Error(String(err));
      if (currentSeq === seq) {
        store.setState({ ...store.getSnapshot(), error: normalized, isPending: false });
      }
      throw normalized;
    }
  };

  const cancel = () => {
    seq += 1;
  };

  return { store, refetch, cancel };
}

export interface RegroundState {
  data: RegroundDelta | null;
  cursor: string | null;
  error: Error | null;
  isPending: boolean;
}

/**
 * Framework-agnostic controller for incremental Merkle-diff context re-grounding.
 * Tracks the latest `nextCursor` automatically across turns.
 */
export function createRegroundController(client: Pick<FabriqClient, "reground">) {
  const initial: RegroundState = {
    data: null,
    cursor: null,
    error: null,
    isPending: false,
  };
  const store = createExternalStore<RegroundState>(initial);

  const reground = async (request: RegroundRequest = {}): Promise<RegroundDelta> => {
    const prev = store.getSnapshot();
    const cursor = request.cursor ?? prev.cursor ?? undefined;
    store.setState({ ...prev, isPending: true, error: null });
    try {
      const delta = await client.reground({ ...request, cursor });
      store.setState({
        data: delta,
        cursor: delta.nextCursor || prev.cursor,
        error: null,
        isPending: false,
      });
      return delta;
    } catch (err) {
      const normalized = err instanceof Error ? err : new Error(String(err));
      store.setState({ ...store.getSnapshot(), error: normalized, isPending: false });
      throw normalized;
    }
  };

  const reset = () => {
    store.setState(initial);
  };

  return { store, reground, reset };
}

/** Framework-agnostic live-query store binding a `LiveSubscription` lifecycle. */
export function createLiveQueryStore<T = Record<string, unknown>>(
  client: Pick<FabriqClient, "subscribe" | "bookmark">,
  getOptions: () => SubscribeOptions<T>,
  initial: LiveSnapshot<T>,
) {
  const store = createExternalStore<LiveSnapshot<T>>(initial);
  let activeSub: LiveSubscription<T> | null = null;

  const mount = () => {
    const sub = client.subscribe<T>(getOptions());
    activeSub = sub;
    store.setState(sub.getSnapshot());
    const unsub = sub.subscribe(() => {
      store.setState(sub.getSnapshot());
    });
    return () => {
      unsub();
      sub.close();
      if (activeSub === sub) {
        activeSub = null;
      }
    };
  };

  return {
    store,
    mount,
    reconnect: async () => {
      if (activeSub) {
        await activeSub.reconnect();
      }
    },
    applyOptimistic: (mutation: OptimisticMutation<T>) => {
      activeSub?.applyOptimistic(mutation);
    },
    confirm: (aggId: string, confirmedVersion: number) => {
      activeSub?.confirm(aggId, confirmedVersion);
    },
    reject: (mutationId: string) => {
      activeSub?.reject(mutationId);
    },
  };
}
