import { useCallback, useEffect, useMemo } from "react";
import type { FeatureCollection } from "geojson";
import type { Map as MapLibreMap } from "maplibre-gl";
import { useQueryClient } from "@tanstack/react-query";
import { importedFeaturesKey } from "@/api/useImportedLayers";
import {
  hideHighlight,
  hideImportedSelection,
  showHighlight,
  showImportedSelection,
} from "@/components/Layers/layerUtils";
import { useImportedLayersContext } from "@/components/Layers/UserLayers/ImportedLayersContext";
import {
  importedKey,
  useSelectArea,
  type SelectedFeature,
} from "@/components/MapTools/SelectAreaContext";

/** Uploaded features in Select area: draws them, and returns how a click adds one. */
export const useImportedSelection = (map: MapLibreMap | null) => {
  const { selected, focusedId, remove } = useSelectArea();
  const { layers } = useImportedLayersContext();
  const queryClient = useQueryClient();

  // Named by its layer, as Identify and What's here do.
  const toSelected = useCallback(
    (layerId: string, id: number): SelectedFeature | null => {
      const layer = layers.find((candidate) => candidate.id === layerId);
      const feature = queryClient
        .getQueryData<FeatureCollection>(importedFeaturesKey(layerId))
        ?.features.find((candidate) => candidate.id === id);
      if (!layer || !feature?.geometry) return null;
      return {
        featureId: importedKey(id),
        label: layer.name,
        imported: { layerId, id, geometry: feature.geometry },
      };
    },
    [layers, queryClient],
  );

  const geometries = useMemo(
    () =>
      selected.flatMap(({ imported }) => (imported ? [imported.geometry] : [])),
    [selected],
  );

  useEffect(() => {
    if (!map) return;
    if (geometries.length) showImportedSelection(map, geometries);
    else hideImportedSelection(map);
  }, [map, geometries]);

  useEffect(() => {
    if (!map) return undefined;
    return () => hideImportedSelection(map);
  }, [map]);

  const focused = selected.find(
    ({ featureId }) => featureId === focusedId,
  )?.imported;
  const focusedGeometry = focused?.geometry ?? null;

  useEffect(() => {
    if (!map || !focusedGeometry) return undefined;
    showHighlight(map, {
      objectName: null,
      featureId: null,
      geometry: focusedGeometry,
    });
    return () => hideHighlight(map);
  }, [map, focusedGeometry]);

  // A deleted layer's features leave the selection with it.
  useEffect(() => {
    const kept = new Set(layers.map(({ id }) => id));
    selected
      .filter(({ imported }) => imported && !kept.has(imported.layerId))
      .forEach(({ featureId }) => remove(featureId));
  }, [layers, selected, remove]);

  return toSelected;
};
