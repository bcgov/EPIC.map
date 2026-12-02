import { describe, expect, it, vi } from "vitest";
import type { Map as MapLibreMap } from "maplibre-gl";
import type { CatalogueLayer } from "@/api/useCatalogueSearch";
import {
  hideOutlineLayer,
  importedLayerIdOf,
  importedStyleLayerIds,
  rasterLayerIdOfSource,
  refreshRasterLayer,
  removeImportedLayer,
  setImportedLayerOpacity,
  setImportedLayerVisibility,
  showImportedLayer,
  setOutlineLayerMaxZoom,
  setWmsLayerMinZoom,
  showOutlineLayer,
  showRasterLayer,
  showWmsLayer,
  withoutFavourites,
} from "@/components/Layers/layerUtils";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  OUTLINE_COLOR,
  outlineTileUrl,
  WMS_MAX_LAYER_ZOOM,
  WMS_MIN_ZOOM,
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

describe("outlineTileUrl", () => {
  const url = outlineTileUrl(layer.objectName!);

  it("asks the warehouse for the layer's own geometry, styled by us", () => {
    expect(url).toContain(`LAYERS=pub:${layer.objectName}`);
    expect(url).toContain("SLD_BODY=");
    expect(decodeURIComponent(url)).toContain(
      `<Name>pub:${layer.objectName}</Name>`,
    );
  });

  it("carries a style that strokes and never fills", () => {
    const sld = decodeURIComponent(url);

    expect(sld).toContain(`<CssParameter name="stroke">${OUTLINE_COLOR}`);
    expect(sld).not.toContain("fill");
  });

  it("declares no scale limit, which is what lets the outline draw at all", () => {
    // The limit that hides the layer lives in its published style, so a style
    // of our own carrying none is the whole mechanism.
    expect(decodeURIComponent(url)).not.toContain("ScaleDenominator");
  });

  it("draws points as marks, and nothing else as one", () => {
    const sld = decodeURIComponent(url);

    // Without the geometry-type filter a PointSymbolizer also lands on every
    // polygon's centroid, which reads as noise over the outline itself.
    expect(sld).toContain("<ogc:Literal>*Point*</ogc:Literal>");
    expect(sld).toContain("<ElseFilter/>");
  });

  it("leaves MapLibre's placeholder intact and stays inside a GET", () => {
    expect(url).toContain("BBOX={bbox-epsg-3857}");
    expect(url.length).toBeLessThan(2048);
  });
});

describe("showOutlineLayer", () => {
  it("waits for the style, then adds one raster on the tile grid", () => {
    const { map, added, sources, fire } = fakeMap();

    showOutlineLayer(map, layer);
    expect(added).toHaveLength(0);

    fire("styledata");

    expect(sources).toHaveLength(1);
    expect(sources[0].tileSize).toBe(WMS_TILE_SIZE_PX);
    expect(added).toHaveLength(1);
  });

  it("starts on the provisional floor, so it cannot outlast an unknown one", () => {
    const { map, added, fire } = fakeMap();

    showOutlineLayer(map, layer);
    fire("styledata");

    // Whatever the layer's raster is gated on, the outline has to stop there.
    expect(added[0].maxzoom).toBe(WMS_MIN_ZOOM);
  });

  it("reveals the outline it has rather than adding a second", () => {
    const { map, added, visibility, fire } = fakeMap();

    showOutlineLayer(map, layer);
    fire("styledata");

    showOutlineLayer(map, layer);
    fire("styledata");

    expect(added).toHaveLength(1);
    expect(visibility).toEqual([{ id: added[0].id, value: "visible" }]);
  });

  it("gives the outline and the layer separate ids on the map", () => {
    // They coexist on one style and differ only by zoom range, so a collision
    // here would have one silently replacing the other.
    const { map, added, fire } = fakeMap();

    showWmsLayer(map, layer, 100);
    showOutlineLayer(map, layer);
    fire("styledata");

    expect(added).toHaveLength(2);
    expect(added[0].id).not.toBe(added[1].id);
  });
});

describe("setOutlineLayerMaxZoom", () => {
  it("hands over at the zoom the layer itself starts drawing", () => {
    const { map, added, zoomRanges, fire } = fakeMap();

    showOutlineLayer(map, layer);
    fire("styledata");

    setOutlineLayerMaxZoom(map, layer.id, 11);
    fire("styledata");

    expect(zoomRanges).toEqual([
      { id: added[0].id, minzoom: MIN_ZOOM, maxzoom: 11 },
    ]);
  });

  it("draws nothing for a layer that declares no limit", () => {
    // Such a layer draws at every zoom, so there is no zoom left to outline.
    // MapLibre renders nothing when maxzoom meets minzoom.
    const { map, added, zoomRanges, fire } = fakeMap();

    showOutlineLayer(map, layer);
    fire("styledata");

    setOutlineLayerMaxZoom(map, layer.id, null);
    fire("styledata");

    expect(zoomRanges).toEqual([
      { id: added[0].id, minzoom: MIN_ZOOM, maxzoom: MIN_ZOOM },
    ]);
  });

  it("meets the layer's own floor exactly, leaving no zoom uncovered", () => {
    const { map, added, zoomRanges, fire } = fakeMap();

    showWmsLayer(map, layer, 100);
    showOutlineLayer(map, layer);
    fire("styledata");

    setWmsLayerMinZoom(map, layer.id, 11);
    setOutlineLayerMaxZoom(map, layer.id, 11);
    fire("styledata");

    const outline = zoomRanges.find((range) => range.id === added[1].id);
    const wms = zoomRanges.find((range) => range.id === added[0].id);

    // The handoff is MapLibre's, and it only works if these meet: a gap leaves
    // the layer invisible at zooms the panel says it is on for.
    expect(outline?.maxzoom).toBe(wms?.minzoom);
  });
});

describe("hideOutlineLayer", () => {
  it("hides the raster and keeps it for the next time the layer is on", () => {
    const { map, added, visibility, fire } = fakeMap();

    showOutlineLayer(map, layer);
    fire("styledata");
    visibility.length = 0;

    hideOutlineLayer(map, layer.id);
    fire("styledata");

    expect(visibility).toEqual([{ id: added[0].id, value: "none" }]);
    expect(added).toHaveLength(1);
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

describe("showRasterLayer", () => {
  const SGW_TILES =
    "https://test.apps.gov.bc.ca/ext/sgw/geo.allgov" +
    "?SERVICE=WMS&BBOX={bbox-epsg-3857}";

  it("draws the given tiles from the given zoom, with no outline", () => {
    const { map, added, sources, fire } = fakeMap();

    showRasterLayer(map, "sgw-WHSE_X.Y", SGW_TILES, 60, 3);
    fire("styledata");

    expect(sources).toEqual([
      { type: "raster", tiles: [SGW_TILES], tileSize: WMS_TILE_SIZE_PX },
    ]);
    expect(added).toHaveLength(1);
    expect(added[0].minzoom).toBe(3);
  });

  it("leaves catalogue layers on openmaps at the WMS floor", () => {
    const { map, added, sources, fire } = fakeMap();

    showWmsLayer(map, layer, 100);
    fire("styledata");

    expect(sources[0].tiles?.[0]).toContain(
      `openmaps.gov.bc.ca/geo/pub/${layer.objectName}/ows?`,
    );
    expect(added[0].minzoom).toBe(WMS_MIN_ZOOM);
  });
});

describe("refreshRasterLayer", () => {
  const readyMap = (sourceIds: string[]) => {
    const refreshTiles = vi.fn();
    const map = {
      isStyleLoaded: () => true,
      getSource: (id: string) => (sourceIds.includes(id) ? {} : undefined),
      refreshTiles,
    } as unknown as MapLibreMap;
    return { map, refreshTiles };
  };

  it("refetches a drawn raster's tiles", () => {
    const sourceId = "epic-wms-src-sgw-WHSE_X.Y";
    const { map, refreshTiles } = readyMap([sourceId]);

    refreshRasterLayer(map, "sgw-WHSE_X.Y");

    expect(refreshTiles).toHaveBeenCalledWith(sourceId);
  });

  it("does nothing for a raster never drawn", () => {
    const { map, refreshTiles } = readyMap([]);

    refreshRasterLayer(map, "sgw-WHSE_X.Y");

    expect(refreshTiles).not.toHaveBeenCalled();
  });
});

describe("rasterLayerIdOfSource", () => {
  it("reads the panel id back out of a raster source", () => {
    expect(rasterLayerIdOfSource("epic-wms-src-sgw-WHSE_X.Y")).toBe(
      "sgw-WHSE_X.Y",
    );
  });

  it("returns null for any other source", () => {
    expect(rasterLayerIdOfSource("epic-local-src-WHSE_X.Y")).toBeNull();
    expect(rasterLayerIdOfSource("epic-wms-src-")).toBeNull();
    expect(rasterLayerIdOfSource("basemap")).toBeNull();
  });
});
