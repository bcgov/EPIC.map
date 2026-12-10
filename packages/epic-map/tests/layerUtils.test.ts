import { describe, expect, it } from "vitest";
import type { Map as MapLibreMap } from "maplibre-gl";
import type { CatalogueLayer } from "@/api/useCatalogueSearch";
import {
  hideImportedSelection,
  importedLayerIdOf,
  importedStyleLayerIds,
  removeImportedLayer,
  setImportedLayerOpacity,
  setImportedLayerVisibility,
  showImportedLayer,
  showImportedSelection,
  setWmsLayerMinZoom,
  showWmsLayer,
  withoutFavourites,
} from "@/components/Layers/layerUtils";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  WMS_MAX_LAYER_ZOOM,
  WMS_MIN_ZOOM,
  WIDGET_ID_PREFIX,
  WMS_TILE_SIZE_PX,
} from "@/utils/config";

const layer: CatalogueLayer = {
  id: "cat-0c1c0e2d-6a5e-4d9d-9c3f-1e2b3c4d5e6f",
  packageId: "0c1c0e2d-6a5e-4d9d-9c3f-1e2b3c4d5e6f",
  objectName: "WHSE_ADMIN_BOUNDARIES.CLAB_INDIAN_RESERVES",
  name: "Indian Reserves",
  lastUpdated: "",
  description: null,
  metadataUrl: "https://example.invalid",
};

/**
 * Enough of a map to record what was added and to fire the two events the
 * helpers listen for. `isStyleLoaded` stays false throughout: that is the state
 * a map is in while the basemap's tiles and sprite are still downloading.
 */
const fakeMap = () => {
  const handlers = new Map<string, Set<() => void>>();
  const added: { id: string; minzoom?: number; maxzoom?: number }[] = [];
  const sources: { tiles?: string[]; tileSize?: number }[] = [];
  const zoomRanges: { id: string; minzoom: number; maxzoom: number }[] = [];
  const visibility: { id: string; value: string }[] = [];

  const map = {
    isStyleLoaded: () => false,
    on: (event: string, handler: () => void) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)?.add(handler);
    },
    off: (event: string, handler: () => void) => {
      handlers.get(event)?.delete(handler);
    },
    // Realistic: a layer is findable only once it has been added, which is
    // what tells the "draw it" path from the "reveal it" one.
    getLayer: (id: string) => added.find((spec) => spec.id === id),
    setLayerZoomRange: (id: string, minzoom: number, maxzoom: number) =>
      zoomRanges.push({ id, minzoom, maxzoom }),
    getSource: () => undefined,
    addSource: (_id: string, spec: { tiles?: string[]; tileSize?: number }) =>
      sources.push(spec),
    addLayer: (spec: { id: string; minzoom?: number; maxzoom?: number }) =>
      added.push(spec),
    setLayoutProperty: (id: string, _key: string, value: string) =>
      visibility.push({ id, value }),
  };

  return {
    map: map as unknown as MapLibreMap,
    added,
    sources,
    zoomRanges,
    visibility,
    fire: (event: string) => {
      for (const handler of [...(handlers.get(event) ?? [])]) handler();
    },
    listeners: (event: string) => handlers.get(event)?.size ?? 0,
  };
};

describe("showWmsLayer", () => {
  it("draws once the stylesheet is in place, before the tiles are", () => {
    const { map, added, fire } = fakeMap();

    showWmsLayer(map, layer, 100);
    expect(added).toHaveLength(0);

    fire("styledata");
    expect(added).toHaveLength(1);
  });

  it("draws on idle when styledata has already been and gone", () => {
    // The layers restored on page load arrive after the style is parsed, so
    // there is no styledata left to wait for. Without idle they never appear.
    const { map, added, fire } = fakeMap();

    showWmsLayer(map, layer, 100);
    fire("idle");

    expect(added).toHaveLength(1);
  });

  it("draws once, and stops listening after it has", () => {
    const { map, added, fire, listeners } = fakeMap();

    showWmsLayer(map, layer, 100);
    fire("styledata");
    fire("idle");
    fire("styledata");

    expect(added).toHaveLength(1);
    expect(listeners("styledata")).toBe(0);
    expect(listeners("idle")).toBe(0);
  });

  it("adds the layer with the floor the panel reports against", () => {
    const { map, added, fire } = fakeMap();

    showWmsLayer(map, layer, 100);
    fire("styledata");

    expect(added[0].minzoom).toBe(WMS_MIN_ZOOM);
  });
});

describe("WMS tile requests", () => {
  it("asks openmaps for exactly the pixels the tile grid expects", () => {
    const { map, sources, fire } = fakeMap();

    showWmsLayer(map, layer, 100);
    fire("styledata");

    // Divergence here does not throw: the tiles simply render at the wrong
    // resolution, which reads as a blurry or doubled layer rather than a bug.
    const [source] = sources;
    expect(source.tileSize).toBe(WMS_TILE_SIZE_PX);
    expect(source.tiles?.[0]).toContain(
      `WIDTH=${WMS_TILE_SIZE_PX}&HEIGHT=${WMS_TILE_SIZE_PX}`,
    );
  });
});

describe("setWmsLayerMinZoom", () => {
  it("replaces the provisional floor with the layer's published one", () => {
    const { map, added, zoomRanges, fire } = fakeMap();

    showWmsLayer(map, layer, 100);
    fire("styledata");
    expect(added[0].minzoom).toBe(WMS_MIN_ZOOM);

    setWmsLayerMinZoom(map, layer.id, 11);
    fire("styledata");

    expect(zoomRanges).toHaveLength(1);
    expect(zoomRanges[0].minzoom).toBe(11);
  });

  it("clears the floor for a layer that declares no scale limit", () => {
    const { map, zoomRanges, fire } = fakeMap();

    showWmsLayer(map, layer, 100);
    fire("styledata");
    setWmsLayerMinZoom(map, layer.id, null);
    fire("styledata");

    expect(zoomRanges[0].minzoom).toBe(MIN_ZOOM);
  });

  it("keeps the layer drawn at full zoom", () => {
    const { map, zoomRanges, fire } = fakeMap();

    showWmsLayer(map, layer, 100);
    fire("styledata");
    setWmsLayerMinZoom(map, layer.id, 8);
    fire("styledata");

    // A layer is hidden at zooms at or above its maxzoom, so an upper bound of
    // MAX_ZOOM would blank every layer exactly when fully zoomed in.
    expect(zoomRanges[0].maxzoom).toBeGreaterThan(MAX_ZOOM);
    expect(zoomRanges[0].maxzoom).toBe(WMS_MAX_LAYER_ZOOM);
  });
});

describe("imported layers on the map", () => {
  const LAYER_ID = "0b8f6a57-3c0e-4c55-9d38-8e5a4c1c2f10";
  const features = { type: "FeatureCollection" as const, features: [] };

  /** A map whose style is ready, recording sources, layers and every change. */
  const readyMap = () => {
    const sources = new Map<string, unknown>();
    const layers: { id: string; paint: Record<string, unknown> }[] = [];
    const layout: { id: string; value: string }[] = [];
    const paint: { id: string; property: string; value: unknown }[] = [];
    const map = {
      isStyleLoaded: () => true,
      getSource: (id: string) => sources.get(id),
      addSource: (id: string, spec: unknown) => sources.set(id, spec),
      getLayer: (id: string) => layers.find((layer) => layer.id === id),
      addLayer: (spec: { id: string; paint: Record<string, unknown> }) =>
        layers.push(spec),
      setLayoutProperty: (id: string, _key: string, value: string) =>
        layout.push({ id, value }),
      setPaintProperty: (id: string, property: string, value: unknown) =>
        paint.push({ id, property, value }),
      removeLayer: (id: string) =>
        layers.splice(layers.findIndex((layer) => layer.id === id), 1),
      removeSource: (id: string) => sources.delete(id),
    };
    return { map: map as unknown as MapLibreMap, sources, layers, layout, paint };
  };

  it("names each map layer so it can be traced back to its imported layer", () => {
    for (const id of importedStyleLayerIds(LAYER_ID))
      expect(importedLayerIdOf(id)).toBe(LAYER_ID);
  });

  it("does not mistake a catalogue layer for an imported one", () => {
    expect(importedLayerIdOf(`epic-wms-cat-${LAYER_ID}`)).toBeNull();
  });

  it("draws fill, line and point once, at the opacity already chosen", () => {
    const { map, sources, layers } = readyMap();

    showImportedLayer(map, LAYER_ID, features, 65);
    showImportedLayer(map, LAYER_ID, features, 65);

    expect(sources.size).toBe(1);
    expect(layers.map((layer) => layer.id)).toEqual(importedStyleLayerIds(LAYER_ID));
    expect(layers[0].paint["fill-opacity"]).toBe(0.65);
    expect(layers[2].paint["circle-stroke-opacity"]).toBe(0.65);
  });

  it("draws grey at 30%, only a polygon's outline darker", () => {
    const { map, layers } = readyMap();
    showImportedLayer(map, LAYER_ID, features, 100);

    expect(layers[0].paint["fill-color"]).toBe("rgba(110, 110, 110, 0.3)");
    expect(layers[1].paint["line-color"]).toEqual([
      "match",
      ["geometry-type"],
      "LineString",
      "#6E6E6E",
      "#4A4A4A",
    ]);
    expect(layers[2].paint["circle-stroke-color"]).toBe("#FFFFFF");
  });

  it("hides every part of a layer switched off", () => {
    const { map, layout } = readyMap();
    showImportedLayer(map, LAYER_ID, features, 100);

    setImportedLayerVisibility(map, LAYER_ID, false);

    expect(layout).toHaveLength(3);
    expect(layout.every(({ value }) => value === "none")).toBe(true);
  });

  it("repaints every opacity property, as a fraction", () => {
    const { map, paint } = readyMap();
    showImportedLayer(map, LAYER_ID, features, 100);

    setImportedLayerOpacity(map, LAYER_ID, 40);

    expect(paint.map(({ property }) => property)).toEqual([
      "fill-opacity",
      "line-opacity",
      "circle-opacity",
      "circle-stroke-opacity",
    ]);
    expect(paint.every(({ value }) => value === 0.4)).toBe(true);
  });

  it("takes every part of a deleted layer off the map, source and all", () => {
    const { map, sources, layers } = readyMap();
    const OTHER_ID = "6f1d2c3b-4a59-4e8f-9b7a-1c2d3e4f5a6b";
    showImportedLayer(map, LAYER_ID, features, 100);
    showImportedLayer(map, OTHER_ID, features, 100);

    removeImportedLayer(map, LAYER_ID);

    expect(layers.map((layer) => layer.id)).toEqual(importedStyleLayerIds(OTHER_ID));
    expect(sources.size).toBe(1);
  });

  it("removes nothing for a layer that was never drawn", () => {
    const { map, sources, layers } = readyMap();
    showImportedLayer(map, LAYER_ID, features, 100);

    removeImportedLayer(map, "6f1d2c3b-4a59-4e8f-9b7a-1c2d3e4f5a6b");

    expect(layers).toHaveLength(3);
    expect(sources.size).toBe(1);
  });
});

describe("uploaded features in the Select area selection", () => {
  const HIGHLIGHT = `${WIDGET_ID_PREFIX}highlight-fill`;
  const POINT = { type: "Point" as const, coordinates: [-123, 49] };
  const LINE = {
    type: "LineString" as const,
    coordinates: [
      [-123, 49],
      [-122, 50],
    ],
  };

  /** A parsed style already holding the gold highlight. */
  const parsedMap = () => {
    const data: unknown[] = [];
    const sources = new Map<string, { setData: (next: unknown) => void }>();
    const layers: { id: string; before?: string }[] = [{ id: HIGHLIGHT }];
    const map = {
      getStyle: () => ({ layers }),
      getSource: (id: string) => sources.get(id),
      addSource: (id: string, spec: { data: unknown }) => {
        data.push(spec.data);
        sources.set(id, { setData: (next) => data.push(next) });
      },
      getLayer: (id: string) => layers.find((layer) => layer.id === id),
      addLayer: (spec: { id: string }, before?: string) =>
        layers.push({ id: spec.id, before }),
      removeLayer: (id: string) =>
        layers.splice(layers.findIndex((layer) => layer.id === id), 1),
      removeSource: (id: string) => sources.delete(id),
    };
    return { map: map as unknown as MapLibreMap, data, sources, layers };
  };

  const geometries = (collection: unknown) =>
    (collection as { features: { geometry: unknown }[] }).features.map(
      ({ geometry }) => geometry,
    );

  it("outlines them beneath the gold highlight, and redraws in place", () => {
    const { map, data, layers } = parsedMap();

    showImportedSelection(map, [POINT]);
    showImportedSelection(map, [POINT, LINE]);

    const added = layers.slice(1);
    expect(added).toHaveLength(2);
    expect(added.every(({ before }) => before === HIGHLIGHT)).toBe(true);
    expect(data.map(geometries)).toEqual([[POINT], [POINT, LINE]]);
  });

  it("is never taken for an uploaded layer a click could select", () => {
    const { map, layers } = parsedMap();

    showImportedSelection(map, [POINT]);

    expect(layers.map(({ id }) => importedLayerIdOf(id))).toEqual([null, null, null]);
  });

  it("takes the outline and its source away", () => {
    const { map, sources, layers } = parsedMap();
    showImportedSelection(map, [POINT]);

    hideImportedSelection(map);

    expect(layers.map(({ id }) => id)).toEqual([HIGHLIGHT]);
    expect(sources.size).toBe(0);
  });
});

describe("withoutFavourites", () => {
  const enabled = [{ id: "cat-a" }, { id: "cat-b" }, { id: "cat-c" }];

  it("leaves a favourite out of the enabled layers group", () => {
    expect(withoutFavourites(enabled, new Set(["cat-b"]))).toEqual([
      { id: "cat-a" },
      { id: "cat-c" },
    ]);
  });

  it("keeps every layer when none is a favourite", () => {
    expect(withoutFavourites(enabled, new Set(["cat-z"]))).toEqual(enabled);
  });
});
