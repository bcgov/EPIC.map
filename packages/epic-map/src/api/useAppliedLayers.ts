import { useCallback, useEffect, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import { isPendingId, nextPendingId } from "@/api/pendingIds";
import {
  keepCachedDetails,
  type CatalogueLayer,
} from "@/api/useCatalogueSearch";
import { useOptimisticList } from "@/api/useOptimisticList";
import { usePendingSet } from "@/api/usePendingSet";
import {
  CATALOGUE_DATASET_URL,
  OPACITY_SAVE_DEBOUNCE_MS,
} from "@/utils/config";
import { epicMapQueryKey } from "@/utils/queryKeys";
import { useMapWidget } from "@/widget/MapWidgetContext";

const APPLIED_LAYERS_PATH = "/users/me/layers";

const APPLIED_LAYERS_KEY = epicMapQueryKey("users", "me", "layers");

/** Shared by both toggles, so each can tell whether the other is still out. */
const TOGGLE_MUTATION_KEY = epicMapQueryKey("users", "me", "layers", "toggle");

interface AppliedLayerResponse {
  id: number;
  source: string;
  package_id: string;
  object_name: string;
  display_name: string;
  // Optional: absent from an API older than this widget.
  description?: string | null;
  last_updated?: string | null;
  opacity: number;
  sort_order: number;
}

export interface AppliedLayer extends CatalogueLayer {
  /** Primary key of the row, and what PATCH and DELETE address. */
  appliedId: number;
  opacity: number;
}

/** A layer with something to draw. The API rejects one without it. */
type MappableLayer = CatalogueLayer & { objectName: string };

interface ApplyVariables {
  layer: MappableLayer;
  opacity: number;
}

interface OpacityVariables {
  appliedId: number;
  layerId: string;
  opacity: number;
  previous: number;
}

export const toAppliedLayer = (row: AppliedLayerResponse): AppliedLayer => ({
  id: `cat-${row.package_id}`,
  packageId: row.package_id,
  objectName: row.object_name,
  name: row.display_name,
  lastUpdated: row.last_updated ?? "",
  description: row.description ?? null,
  metadataUrl: `${CATALOGUE_DATASET_URL}/${row.package_id}`,
  appliedId: row.id,
  opacity: row.opacity,
});

/**
 * The layers the signed-in user has switched on, persisted by map-api.
 *
 * Every change is written to the cache first, so the panel and the map move
 * with the control rather than a round trip behind it. A refused call puts the
 * list back; the axios instance has already told the host about the error.
 */
export const useAppliedLayers = () => {
  const { api } = useMapWidget();
  const { pendingIds, markPending } = usePendingSet();

  // One timer per layer, so dragging two sliders in turn saves both.
  const opacityTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const savingOpacity = useRef(new Set<string>());

  // The opacity before a run of slider changes, which a failed save restores.
  const opacityBefore = useRef(new Map<string, number>());

  const {
    items: layers,
    isPending,
    error,
    retry,
    read,
    update,
    begin,
    rollback,
    invalidateAfterLast,
  } = useOptimisticList<AppliedLayer>(
    APPLIED_LAYERS_KEY,
    async (signal, cached) => {
      const response = await api.get<AppliedLayerResponse[]>(
        APPLIED_LAYERS_PATH,
        { signal },
      );
      return keepCachedDetails(
        response.data.map(toAppliedLayer),
        cached(),
        // A queued or in-flight save means the server has not stored this
        // layer's opacity yet, so its answer is stale and the slider is right.
        (layer, seen) =>
          opacityTimers.current.has(layer.id) ||
          savingOpacity.current.has(layer.id)
            ? { opacity: seen.opacity }
            : {},
      );
    },
  );

  const patchCache = useCallback(
    (layerId: string, changes: Partial<AppliedLayer>) => {
      update((list) =>
        list.map((entry) =>
          entry.id === layerId ? { ...entry, ...changes } : entry,
        ),
      );
    },
    [update],
  );

  const { mutate: applyMutate } = useMutation({
    mutationKey: TOGGLE_MUTATION_KEY,
    mutationFn: async ({ layer, opacity }: ApplyVariables) => {
      const response = await api.post<AppliedLayerResponse>(
        APPLIED_LAYERS_PATH,
        {
          package_id: layer.packageId,
          object_name: layer.objectName,
          display_name: layer.name,
          description: layer.description,
          last_updated: layer.lastUpdated || null,
          opacity,
        },
      );
      return response.data;
    },
    onMutate: ({ layer, opacity }) => {
      markPending(layer.id, true);
      return begin((list) => [
        ...list,
        { ...layer, appliedId: nextPendingId(), opacity },
      ]);
    },
    onSuccess: (row, { layer }) => {
      // Only the id: the optimistic entry already holds the description and date.
      patchCache(layer.id, { appliedId: row.id });
    },
    onError: (_error, _variables, snapshot) => rollback(snapshot),
    onSettled: (_row, _error, { layer }) => {
      markPending(layer.id, false);
      invalidateAfterLast(TOGGLE_MUTATION_KEY);
    },
  });

  const { mutate: removeMutate } = useMutation({
    mutationKey: TOGGLE_MUTATION_KEY,
    mutationFn: async (layer: AppliedLayer) => {
      await api.delete(`${APPLIED_LAYERS_PATH}/${layer.appliedId}`);
    },
    onMutate: (layer) => {
      markPending(layer.id, true);
      return begin((list) => list.filter((entry) => entry.id !== layer.id));
    },
    onError: (_error, _layer, snapshot) => rollback(snapshot),
    onSettled: (_data, _error, layer) => {
      markPending(layer.id, false);
      invalidateAfterLast(TOGGLE_MUTATION_KEY);
    },
  });

  const { mutate: opacityMutate } = useMutation({
    mutationFn: async ({ appliedId, opacity }: OpacityVariables) => {
      await api.patch(`${APPLIED_LAYERS_PATH}/${appliedId}`, { opacity });
    },
    onError: (_error, { layerId, previous }) => {
      patchCache(layerId, { opacity: previous });
    },
    onSettled: (_data, _error, { layerId }) => {
      savingOpacity.current.delete(layerId);
    },
  });

  const cancelOpacitySave = useCallback((layerId: string) => {
    const timer = opacityTimers.current.get(layerId);
    if (timer === undefined) return;
    clearTimeout(timer);
    opacityTimers.current.delete(layerId);
  }, []);

  useEffect(() => {
    const timers = opacityTimers.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const saveOpacityRef = useRef<(layerId: string, percent: number) => void>();

  const saveOpacity = useCallback(
    (layerId: string, percent: number) => {
      const applied = read().find((entry) => entry.id === layerId);

      if (!applied) return;

      if (!opacityBefore.current.has(layerId)) {
        opacityBefore.current.set(layerId, applied.opacity);
      }
      patchCache(layerId, { opacity: percent });

      cancelOpacitySave(layerId);
      opacityTimers.current.set(
        layerId,
        setTimeout(() => {
          opacityTimers.current.delete(layerId);

          const row = read().find((entry) => entry.id === layerId);
          if (!row) {
            opacityBefore.current.delete(layerId);
            return;
          }
          if (isPendingId(row.appliedId)) {
            saveOpacityRef.current?.(layerId, percent);
            return;
          }
          const previous = opacityBefore.current.get(layerId) ?? row.opacity;
          opacityBefore.current.delete(layerId);
          savingOpacity.current.add(layerId);
          opacityMutate({
            appliedId: row.appliedId,
            layerId,
            previous,
            opacity: percent,
          });
        }, OPACITY_SAVE_DEBOUNCE_MS),
      );
    },
    [read, patchCache, cancelOpacitySave, opacityMutate],
  );

  saveOpacityRef.current = saveOpacity;

  const applyLayer = useCallback(
    (layer: CatalogueLayer, opacity: number) => {
      const { objectName } = layer;
      if (!objectName) return;
      applyMutate({ layer: { ...layer, objectName }, opacity });
    },
    [applyMutate],
  );

  const removeLayer = useCallback(
    (layerId: string) => {
      const applied = read().find((entry) => entry.id === layerId);
      if (!applied || isPendingId(applied.appliedId)) return;

      cancelOpacitySave(layerId);
      opacityBefore.current.delete(layerId);
      removeMutate(applied);
    },
    [read, removeMutate, cancelOpacitySave],
  );

  return {
    layers,
    isPending,
    error,
    pendingIds,
    retry,
    applyLayer,
    removeLayer,
    saveOpacity,
  };
};
