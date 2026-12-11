import { useCallback, useState } from "react";

/** Ids with a request out, so their controls can show it and refuse a second press. */
export const usePendingSet = () => {
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const markPending = useCallback((id: string, pending: boolean) => {
    setPendingIds((current) => {
      const next = new Set(current);
      if (pending) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  return { pendingIds, markPending };
};
