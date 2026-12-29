import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import type {
  Command,
  CommandResult,
  ContextPack,
  FabriqClient,
  LiveSnapshot,
  OptimisticMutation,
  RecallRequest,
  RegroundDelta,
  RegroundRequest,
  SubscribeOptions,
} from "@fabriq-ai/client";

import {
  createCommandController,
  createLiveQueryStore,
  createRecallController,
  createRegroundController,
} from "./store.ts";
import type {
  CommandControllerCallbacks,
  CommandState,
  RecallState,
  RegroundState,
} from "./store.ts";

export type { CommandState, RecallState, RegroundState };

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

  const controller = useMemo(
    () =>
      createLiveQueryStore<T>(
        client,
        () => optionsRef.current,
        {
          rows: optionsRef.current.initialRows ?? [],
          lastEventId: optionsRef.current.lastEventId ?? null,
          bookmark: client.bookmark,
          status: "idle",
          error: null,
          pendingCount: 0,
          fromCache: false,
        },
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, key],
  );

  useEffect(() => controller.mount(), [controller]);

  const snapshot = useSyncExternalStore(
    controller.store.subscribe,
    controller.store.getSnapshot,
    controller.store.getServerSnapshot,
  );

  const reconnect = useCallback(() => controller.reconnect(), [controller]);
  const applyOptimistic = useCallback(
    (mutation: OptimisticMutation<T>) => controller.applyOptimistic(mutation),
    [controller],
  );
  const confirm = useCallback(
    (aggId: string, confirmedVersion: number) => controller.confirm(aggId, confirmedVersion),
    [controller],
  );
  const reject = useCallback((mutationId: string) => controller.reject(mutationId), [controller]);

  return { ...snapshot, reconnect, applyOptimistic, confirm, reject };
}

export type UseCommandOptions = CommandControllerCallbacks;

export interface UseCommandResult<TPayload = Record<string, unknown>> extends CommandState {
  execute: (command: Command<TPayload>) => Promise<CommandResult>;
  reset: () => void;
}

/**
 * Executes Fabriq write commands and publishes state via `useSyncExternalStore`.
 */
export function useCommand<TPayload = Record<string, unknown>>(
  client: FabriqClient,
  options?: UseCommandOptions,
): UseCommandResult<TPayload> {
  const optionsRef = useRef<UseCommandOptions | undefined>(options);
  optionsRef.current = options;

  const controller = useMemo(
    () => createCommandController<TPayload>(client, () => optionsRef.current),
    [client],
  );

  const state = useSyncExternalStore(
    controller.store.subscribe,
    controller.store.getSnapshot,
    controller.store.getServerSnapshot,
  );

  const execute = useCallback((command: Command<TPayload>) => controller.execute(command), [controller]);
  const reset = useCallback(() => controller.reset(), [controller]);

  return { ...state, execute, reset };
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

  const controller = useMemo(
    () => createRecallController<T>(client, () => requestRef.current),
    [client],
  );

  useEffect(() => {
    if (!enabled || !requestRef.current.query) return;
    void controller.refetch().catch(() => {
      // Error state is stored in the external store for subscribers.
    });
    return () => {
      controller.cancel();
    };
  }, [enabled, requestKey, controller]);

  const state = useSyncExternalStore(
    controller.store.subscribe,
    controller.store.getSnapshot,
    controller.store.getServerSnapshot,
  );

  const refetch = useCallback(() => controller.refetch(), [controller]);

  return { ...state, refetch };
}

export interface UseRegroundResult extends RegroundState {
  reground: (request?: RegroundRequest) => Promise<RegroundDelta>;
  reset: () => void;
}

/**
 * Tracks an agent's Merkle-diff re-grounding cursor across turns via
 * `useSyncExternalStore`.
 */
export function useReground(client: FabriqClient): UseRegroundResult {
  const controller = useMemo(() => createRegroundController(client), [client]);
  const state = useSyncExternalStore(
    controller.store.subscribe,
    controller.store.getSnapshot,
    controller.store.getServerSnapshot,
  );
  const reground = useCallback((request?: RegroundRequest) => controller.reground(request), [controller]);
  const reset = useCallback(() => controller.reset(), [controller]);
  return { ...state, reground, reset };
}
