import { useCallback, useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type MutationKey,
  type QueryKey,
} from "@tanstack/react-query";

/** The list before an optimistic change, for a refused request to put back. */
export interface Snapshot<T> {
  previous: T[];
}

const NOTHING: readonly never[] = [];

/**
 * A user's list from map-api, changed in the cache before the server answers.
 *
 * `fetchList` gets `cached` as a function so it reads the cache after its GET,
 * not before: a change made meanwhile is what it should merge with.
 */
export const useOptimisticList = <T>(
  queryKey: QueryKey,
  fetchList: (signal: AbortSignal, cached: () => T[]) => Promise<T[]>,
) => {
  const queryClient = useQueryClient();

  const read = useCallback(
    () => queryClient.getQueryData<T[]>(queryKey) ?? [],
    [queryClient, queryKey],
  );

  const write = useCallback(
    (next: T[]) => {
      queryClient.setQueryData(queryKey, next);
    },
    [queryClient, queryKey],
  );

  const update = useCallback(
    (change: (list: T[]) => T[]) => write(change(read())),
    [read, write],
  );

  const { data, isPending, error, refetch } = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchList(signal, read),
    retry: false,
    staleTime: 5 * 60 * 1000,
  });

  /** For onMutate: write the change at once, and return what it replaced. */
  const begin = useCallback(
    async (change: (list: T[]) => T[]): Promise<Snapshot<T>> => {
      // A GET already out would land after the change and overwrite it.
      await queryClient.cancelQueries({ queryKey });
      const previous = read();
      write(change(previous));
      return { previous };
    },
    [queryClient, queryKey, read, write],
  );

  /** For onError: put back the list `begin` replaced. */
  const rollback = useCallback(
    (snapshot: Snapshot<T> | undefined) => {
      if (snapshot) write(snapshot.previous);
    },
    [write],
  );

  // Not awaited: onSettled would hold the mutation open until the GET lands.
  const invalidate = useCallback(() => {
    queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);

  /**
   * For onSettled: refetch once no other mutation under `mutationKey` is out.
   *
   * `begin` cancels a GET in flight, which on a first change can be the initial
   * load, so this is what fetches the rest of the list.
   */
  const invalidateAfterLast = useCallback(
    (mutationKey: MutationKey) => {
      // The settling mutation still counts itself.
      if (queryClient.isMutating({ mutationKey }) > 1) return;
      invalidate();
    },
    [queryClient, invalidate],
  );

  const items = useMemo<readonly T[]>(() => data ?? NOTHING, [data]);

  return {
    items,
    isPending,
    error,
    retry: refetch,
    read,
    update,
    begin,
    rollback,
    invalidate,
    invalidateAfterLast,
  };
};
