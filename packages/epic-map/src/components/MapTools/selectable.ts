import type { Map as MapLibreMap, Point as MapLibrePoint } from "maplibre-gl";
import {
  importedLayerIdOf,
  localDrawnIds,
} from "@/components/Layers/layerUtils";
import { EAO_OBJECT_NAME, localLayerId } from "@/utils/localLayers";

/** A feature Select area can add, as a click found it. */
export type SelectableHit =
  | { kind: "eao"; featureId: string; label: string }
  | { kind: "imported"; layerId: string; id: number };

/** Drawn EAO and uploaded layers; a switched-off layer has nothing to select. */
const selectableLayers = (map: MapLibreMap): string[] =>
  [
    ...localDrawnIds(map, localLayerId(EAO_OBJECT_NAME)),
    ...(map.getStyle()?.layers ?? [])
      .map(({ id }) => id)
      .filter((id) => importedLayerIdOf(id) !== null),
  ].filter(
    (id) =>
      map.getLayer(id) && map.getLayoutProperty(id, "visibility") !== "none",
  );

/** The topmost EAO or uploaded feature within `tolerance` pixels of a point, or null. */
export const selectableAt = (
  map: MapLibreMap,
  { x, y }: MapLibrePoint,
  tolerance: number,
): SelectableHit | null => {
  const layers = selectableLayers(map);
  if (layers.length === 0) return null;

  const box: [[number, number], [number, number]] = [
    [x - tolerance, y - tolerance],
    [x + tolerance, y + tolerance],
  ];
  for (const feature of map.queryRenderedFeatures(box, { layers })) {
    const layerId = importedLayerIdOf(feature.layer.id);
    if (layerId !== null) {
      if (typeof feature.id === "number")
        return { kind: "imported", layerId, id: feature.id };
      continue;
    }
    const featureId = feature.properties?.feature_id;
    if (typeof featureId !== "string") continue;
    const label = String(feature.properties?.label ?? "").trim();
    return { kind: "eao", featureId, label: label || "Unnamed feature" };
  }
  return null;
};
