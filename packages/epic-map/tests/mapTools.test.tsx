// @vitest-environment jsdom
//
// The tool bar, the selection and What's here's results. Hit tests and map
// drawing need WebGL, so they are stubbed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { FeatureCollection, Polygon } from "geojson";
import { importedFeaturesKey } from "@/api/useImportedLayers";
import type { WhatsHereLayerResult } from "@/api/useWhatsHere";
import type { SelectableHit } from "@/components/MapTools/selectable";

/** What a click lands on. */
const hit: {
  dot: boolean;
  feature: SelectableHit | null;
} = { dot: false, feature: null };

vi.mock("@/components/MapTools/selectable", () => ({
  selectableAt: () => hit.feature,
}));

// Drawing the uploaded selection needs WebGL.
const drawn = vi.hoisted(() => ({
  showImportedSelection: vi.fn(),
  hideImportedSelection: vi.fn(),
  showHighlight: vi.fn(),
  hideHighlight: vi.fn(),
}));

vi.mock("@/components/Layers/layerUtils", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...drawn,
}));

vi.mock("@/components/Projects/projectUtils", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hasProjectAt: () => hit.dot,
}));

const CARIBOU = "WHSE_WILDLIFE_INVENTORY.GCPB_CARIBOU_POPULATION_SP";
const PIP = "WHSE_ADMIN_BOUNDARIES.PIP_CONSULTATION_AREAS_SP";

/** What the Layers panel has on. */
const layers = {
  appliedLayers: [
    { id: "caribou", objectName: CARIBOU, name: "Caribou Herd Locations for BC" },
    { id: "off", objectName: "WHSE_TEST.SWITCHED_OFF", name: "Switched off" },
  ],
  favourites: [{ id: `local-${PIP}`, name: "Profiles of Indigenous People (PIP)" }],
  visibleIds: new Set(["caribou", `local-${PIP}`]),
  layerFloors: {},
};

vi.mock("@/components/Layers/LayersContext", () => ({ useLayers: () => layers }));

const imported = {
  layers: [{ id: "wells", name: "My wells" }],
  shownIds: new Set(["wells"]),
};

const WELL_SITE: Polygon = {
  type: "Polygon",
  coordinates: [[[-123, 49], [-122.9, 49], [-122.9, 49.1], [-123, 49]]],
};

const WELLS_FEATURES: FeatureCollection = {
  type: "FeatureCollection",
  features: [{ type: "Feature", id: 7, geometry: WELL_SITE, properties: {} }],
};

vi.mock("@/components/Layers/UserLayers/ImportedLayersContext", () => ({
  useImportedLayersContext: () => imported,
}));

const search = vi.fn<(request: unknown) => Promise<WhatsHereLayerResult[]>>();

vi.mock("@/api/useWhatsHere", () => ({
  useWhatsHereApi: () => ({ search, warehouseBounds: vi.fn() }),
}));

vi.mock("@/components/MapTools/useResultHighlight", () => ({
  useResultHighlight: () => {},
}));

// Drawing needs WebGL; the distance maths stays real.
const drawMeasure = vi.fn();
const eraseMeasure = vi.fn();

vi.mock("@/components/MapTools/measure", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  drawMeasure: (...args: unknown[]) => drawMeasure(...args),
  eraseMeasure: (...args: unknown[]) => eraseMeasure(...args),
}));

// Only which result is open; the popup has its own test.
vi.mock("@/components/MapTools/ResultInfoPopup", async () => {
  const { useSelectArea } = await import("@/components/MapTools/SelectAreaContext");
  const ResultInfo = () => {
    const { info } = useSelectArea();
    return info ? <div data-testid="result-info">{info.featureKey}</div> : null;
  };
  return { default: ResultInfo };
});

const { default: MapToolsControl } = await import(
  "@/components/MapTools/MapToolsControl"
);
const { SelectAreaProvider } = await import(
  "@/components/MapTools/SelectAreaContext"
);
const { MeasureProvider } = await import("@/components/MapTools/MeasureContext");

const INFO = "Click projects, components or your uploaded features to add them.";
const MEASURE_INFO = "Click points on the map to measure or draw an area.";

const BOUNDARY: SelectableHit = { kind: "eao", featureId: "{F1}", label: "Project Boundary" };
const PUMPHOUSE: SelectableHit = { kind: "eao", featureId: "{A1}", label: "Proposed Pumphouse" };
const WELL: SelectableHit = { kind: "imported", layerId: "wells", id: 7 };

const fakeMap = () => {
  let zooms = true;
  return {
    on: vi.fn(),
    off: vi.fn(),
    doubleClickZoom: {
      isEnabled: () => zooms,
      enable: () => {
        zooms = true;
      },
      disable: () => {
        zooms = false;
      },
    },
    getCanvasContainer: vi.fn(() => canvasContainer),
    // Only Point 1 is ever projected.
    project: () => POINT_1_PX,
    getContainer: () => ({
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
    }),
  };
};
type FakeMap = ReturnType<typeof fakeMap>;

let canvasContainer = document.createElement("div");
const POINT_1_PX = { x: 500, y: 500 };

/** The uploaded layer's features, as the map fetched them. */
const toolsTree = (map: FakeMap | null, client: QueryClient) => (
  <QueryClientProvider client={client}>
    <SelectAreaProvider>
      <MeasureProvider>
        <MapToolsControl map={map as never} />
      </MeasureProvider>
    </SelectAreaProvider>
  </QueryClientProvider>
);

const renderTools = (map: FakeMap | null = null) => {
  const client = new QueryClient();
  client.setQueryData(importedFeaturesKey("wells"), WELLS_FEATURES);
  const rendered = render(toolsTree(map, client));
  return { ...rendered, rerender: () => rendered.rerender(toolsTree(map, client)) };
};

const selectArea = () => screen.getByRole("button", { name: "Select area" });
const measure = () => screen.getByRole("button", { name: "Measure" });
const button = (name: string) => screen.getByRole("button", { name });
const selectedRows = () =>
  within(screen.getByRole("heading", { name: "Selected" }).parentElement!.parentElement!)
    .queryAllByRole("listitem");
const infoShown = () => screen.queryAllByText(INFO).length > 0;

/** Fires a map event at the handlers still listening for it. */
const fire = (
  map: FakeMap,
  type: string,
  point = { x: 1, y: 1 },
  lngLat = { lng: 0, lat: 0 },
  clicks = 1,
) => {
  const listening = map.on.mock.calls.filter(
    ([event, handler]) =>
      event === type &&
      !map.off.mock.calls.some(([, removed]) => removed === handler),
  );
  const originalEvent = new MouseEvent(type, { detail: clicks });
  act(() => listening.forEach(([, handler]) => handler({ point, lngLat, originalEvent })));
};

/** Clicks the map on whatever `hit` describes. */
const clickMap = (map: FakeMap, feature: typeof hit.feature, dot = false) => {
  hit.feature = feature;
  hit.dot = dot;
  fire(map, "click");
};

const RESULTS: WhatsHereLayerResult[] = [
  {
    kind: "catalogue",
    layer: CARIBOU,
    status: "found",
    matched: 2,
    error: null,
    features: [
      { id: `${CARIBOU}.1`, name: "Groundhog", properties: [] },
      { id: `${CARIBOU}.2`, name: "Wells Gray South", properties: [] },
    ],
  },
  {
    kind: "hosted",
    layer: PIP,
    status: "found",
    matched: 1,
    error: null,
    features: [{ id: "{P1}", name: "Adams Lake Indian Band", properties: [] }],
  },
  { kind: "imported", layer: "wells", status: "empty", matched: 0, error: null, features: [] },
];

/** Select area on, the boundary selected, What's here run and answered. */
const withResults = async (results = RESULTS) => {
  search.mockResolvedValue(results);
  const map = fakeMap();
  renderTools(map);
  await userEvent.click(selectArea());
  clickMap(map, BOUNDARY);
  await userEvent.click(button("What’s here"));
  await screen.findByRole("heading", { name: "Selected from layers" });
  return map;
};

const group = (name: string) =>
  screen.getByRole("heading", { name: new RegExp(`^${name}`) }).closest("section")!;

beforeEach(() => {
  canvasContainer = document.createElement("div");
  drawMeasure.mockReset();
  eraseMeasure.mockReset();
  hit.dot = false;
  hit.feature = null;
  search.mockReset();
  Object.values(drawn).forEach((mock) => mock.mockReset());
});
afterEach(cleanup);

describe("map tools", () => {
  it("starts with both tools off and no info card", () => {
    renderTools();

    expect(selectArea().getAttribute("aria-pressed")).toBe("false");
    expect(measure().getAttribute("aria-pressed")).toBe("false");
    expect(infoShown()).toBe(false);
  });

  it("shows the info card while Select area is on, and dismisses it when turned off", async () => {
    renderTools();

    await userEvent.click(selectArea());
    expect(selectArea().getAttribute("aria-pressed")).toBe("true");
    expect(infoShown()).toBe(true);
    expect(screen.getByRole("status").textContent).toBe(INFO);

    await userEvent.click(selectArea());
    expect(selectArea().getAttribute("aria-pressed")).toBe("false");
    expect(infoShown()).toBe(false);
  });

  it("keeps the two tools mutually exclusive", async () => {
    renderTools();

    await userEvent.click(selectArea());
    await userEvent.click(measure());
    expect(measure().getAttribute("aria-pressed")).toBe("true");
    expect(selectArea().getAttribute("aria-pressed")).toBe("false");
    expect(infoShown()).toBe(false);

    await userEvent.click(selectArea());
    expect(selectArea().getAttribute("aria-pressed")).toBe("true");
    expect(measure().getAttribute("aria-pressed")).toBe("false");
  });
});

describe("measuring", () => {
  // 0.01 degrees of latitude apart: about 1.1 km.
  const P1 = { lng: -123, lat: 50 };
  const P2 = { lng: -123, lat: 50.01 };
  const P3 = { lng: -123, lat: 50.02 };
  // P1, P2 and CORNER enclose about 400,000 m².
  const CORNER = { lng: -122.99, lat: 50.01 };
  const ON_P1 = { x: POINT_1_PX.x + 3, y: POINT_1_PX.y - 4 };

  const text = (value: string) => screen.queryByText(value);
  // The status region repeats the hint.
  const card = () => screen.queryByText(MEASURE_INFO, { selector: "p" });
  const segmentRows = () =>
    screen.queryAllByRole("listitem").map((row) => row.textContent);
  const lastDrawn = () => drawMeasure.mock.calls[drawMeasure.mock.calls.length - 1];

  /** Measure on, with a point dropped at each. */
  const placing = async (...at: (typeof P1)[]) => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(measure());
    at.forEach((lngLat) => fire(map, "click", undefined, lngLat));
    return map;
  };

  it("shows the info card while Measure is on, and dismisses it when turned off", async () => {
    renderTools();

    await userEvent.click(measure());
    expect(measure().getAttribute("aria-pressed")).toBe("true");
    expect(card()).not.toBeNull();
    expect(screen.getByRole("status").textContent).toBe(MEASURE_INFO);

    await userEvent.click(measure());
    expect(measure().getAttribute("aria-pressed")).toBe("false");
    expect(card()).toBeNull();
  });

  it("swaps the Select area card for its own", async () => {
    renderTools();

    await userEvent.click(selectArea());
    await userEvent.click(measure());

    expect(infoShown()).toBe(false);
    expect(card()).not.toBeNull();
  });

  it("shows a crosshair over the map while on", async () => {
    await placing();
    expect(canvasContainer.style.cursor).toBe("crosshair");

    await userEvent.click(measure());
    expect(canvasContainer.style.cursor).toBe("");
  });

  it("prompts for the first point beside the pointer, only over the map", async () => {
    const map = await placing();
    expect(text("Add first point")).toBeNull();

    fire(map, "mousemove", { x: 120, y: 80 });
    expect(text("Add first point")).not.toBeNull();
    expect(getComputedStyle(text("Add first point")!).top).toBe("80px");

    fire(map, "mouseout");
    expect(text("Add first point")).toBeNull();
  });

  it("previews the segment being drawn, with its length at the cursor", async () => {
    const map = await placing(P1);

    fire(map, "mousemove", { x: 120, y: 80 }, { lng: -123, lat: 50.003 });

    expect(text("~330 m")).not.toBeNull();
    expect(lastDrawn()).toEqual([
      map,
      [[-123, 50]],
      [
        [-123, 50],
        [-123, 50.003],
      ],
      "open",
    ]);
    expect(card()).toBeNull();
    expect(screen.getByRole("heading", { name: "Line length" })).toBeDefined();
    expect(text("~0 km")).not.toBeNull();
    expect(segmentRows()).toEqual([]);
    expect(text("Click Done to measure the line")).toBeNull();
    expect(button("Done").hasAttribute("disabled")).toBe(true);
  });

  it("draws a disabled Done in the BC Gov disabled style", async () => {
    await placing(P1);
    const { backgroundColor, color, cursor } = getComputedStyle(button("Done"));

    expect({ backgroundColor, color, cursor }).toEqual({
      backgroundColor: "rgb(237, 235, 233)",
      color: "rgb(159, 157, 156)",
      cursor: "not-allowed",
    });
  });

  it("lists each segment and the total, with the hint, from two points", async () => {
    await placing(P1, P2, P3);

    expect(segmentRows()).toEqual([
      "Point 1 \u2192 Point 2~1.1 km",
      "Point 2 \u2192 Point 3~1.1 km",
    ]);
    expect(text("~2.2 km")).not.toBeNull();
    expect(text("Click Done to measure the line")).not.toBeNull();
    expect(button("Done").hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("status").textContent).toBe("Line length about 2.2 km.");
  });

  it("adds one point for a double-click, and only zooms on one again after Done", async () => {
    const map = await placing(P1);
    expect(map.doubleClickZoom.isEnabled()).toBe(false);

    fire(map, "click", undefined, P2);
    fire(map, "click", undefined, P2, 2);
    expect(segmentRows()).toEqual(["Point 1 \u2192 Point 2~1.1 km"]);

    await userEvent.click(button("Done"));
    expect(map.doubleClickZoom.isEnabled()).toBe(true);
  });

  it("undoes the last point, back to the empty state", async () => {
    await placing(P1, P2);

    await userEvent.click(button("Undo"));
    expect(segmentRows()).toEqual([]);
    expect(text("Click Done to measure the line")).toBeNull();

    await userEvent.click(button("Undo"));
    expect(card()).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("finishes the line on Done, keeping it and its lengths but nothing to add to it", async () => {
    const map = await placing(P1, P2);
    fire(map, "mousemove", { x: 120, y: 80 }, { lng: -123, lat: 50.013 });
    expect(text("~330 m")).not.toBeNull();

    await userEvent.click(button("Done"));

    expect(lastDrawn()).toEqual([
      map,
      [
        [-123, 50],
        [-123, 50.01],
      ],
      null,
      "open",
    ]);
    expect(text("~330 m")).toBeNull();
    expect(canvasContainer.style.cursor).toBe("");
    expect(card()).toBeNull();
    expect(segmentRows()).toEqual(["Point 1 \u2192 Point 2~1.1 km"]);
    expect(text("Click Done to measure the line")).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(button("Clear")).toBeDefined();

    fire(map, "click", undefined, P3);
    expect(segmentRows()).toEqual(["Point 1 \u2192 Point 2~1.1 km"]);
  });

  it("clears a finished line and starts again with Measure still on", async () => {
    const map = await placing(P1, P2);
    await userEvent.click(button("Done"));

    await userEvent.click(button("Clear"));

    expect(measure().getAttribute("aria-pressed")).toBe("true");
    expect(card()).not.toBeNull();
    expect(lastDrawn()).toEqual([map, [], null, "open"]);
    expect(canvasContainer.style.cursor).toBe("crosshair");

    fire(map, "click", undefined, P1);
    expect(text("~0 km")).not.toBeNull();
  });

  it("only offers to close the shape from three points", async () => {
    const map = await placing(P1, P2);
    expect(text("Close shape to measure area")).toBeNull();
    expect(screen.queryByRole("button", { name: "Close shape" })).toBeNull();
    expect(lastDrawn()[3]).toBe("open");

    fire(map, "mousemove", ON_P1, P1);
    expect(text("close shape")).toBeNull();

    fire(map, "click", ON_P1, P1);
    expect(screen.getByRole("heading", { name: "Line length" })).toBeDefined();
    expect(segmentRows()).toHaveLength(2);
  });

  it("offers both endings from three points, with the closing edge drawn", async () => {
    await placing(P1, P2, CORNER);

    const done = text("Click Done to measure the line")!;
    expect(done.nextSibling?.textContent).toBe("Close shape to measure area");
    expect(button("Undo")).toBeDefined();
    expect(button("Done")).toBeDefined();
    expect(button("Close shape")).toBeDefined();
    expect(lastDrawn()[3]).toBe("closable");
  });

  it("closes the shape along the closing edge from the Close shape button", async () => {
    const map = await placing(P1, P2, CORNER);

    await userEvent.click(button("Close shape"));

    expect(screen.getByRole("heading", { name: "Selected Area" })).toBeDefined();
    expect(text("~400,000 m²")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Close shape" })).toBeNull();
    expect(lastDrawn()).toEqual([
      map,
      [
        [-123, 50],
        [-123, 50.01],
        [-122.99, 50.01],
      ],
      null,
      "closed",
    ]);
  });

  it("drops the closing edge when Done ends the line instead", async () => {
    await placing(P1, P2, CORNER);

    await userEvent.click(button("Done"));

    expect(screen.getByRole("heading", { name: "Line length" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Close shape" })).toBeNull();
    expect(lastDrawn()[3]).toBe("open");
  });

  it("tags Point 1 and previews the closing edge while hovering it", async () => {
    const map = await placing(P1, P2, CORNER);

    fire(map, "mousemove", ON_P1, { lng: -123.0001, lat: 50.0001 });

    const tag = text("close shape")!;
    expect(getComputedStyle(tag).left).toBe("514px");
    expect(getComputedStyle(tag).top).toBe("500px");
    expect(lastDrawn()).toEqual([
      map,
      [
        [-123, 50],
        [-123, 50.01],
        [-122.99, 50.01],
      ],
      [
        [-122.99, 50.01],
        [-123, 50],
      ],
      "closable",
    ]);

    fire(map, "mousemove", { x: 120, y: 80 }, P3);
    expect(text("close shape")).toBeNull();
  });

  it("closes the shape on Point 1 and shows its area, with only Clear", async () => {
    const map = await placing(P1, P2, CORNER);

    fire(map, "click", ON_P1, P1);

    expect(screen.getByRole("heading", { name: "Selected Area" })).toBeDefined();
    expect(text("~400,000 m²")).not.toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Selected area about 400,000 m².");
    expect(segmentRows()).toEqual([]);
    expect(text("Click Done to measure the line")).toBeNull();
    expect(text("Close shape to measure area")).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(button("Clear")).toBeDefined();
    expect(lastDrawn()).toEqual([
      map,
      [
        [-123, 50],
        [-123, 50.01],
        [-122.99, 50.01],
      ],
      null,
      "closed",
    ]);
    expect(canvasContainer.style.cursor).toBe("");

    fire(map, "click", undefined, P3);
    expect(text("~400,000 m²")).not.toBeNull();
  });

  it("clears a closed shape and starts again with Measure still on", async () => {
    const map = await placing(P1, P2, CORNER);
    fire(map, "click", ON_P1, P1);

    await userEvent.click(button("Clear"));

    expect(measure().getAttribute("aria-pressed")).toBe("true");
    expect(card()).not.toBeNull();
    expect(lastDrawn()).toEqual([map, [], null, "open"]);
    expect(canvasContainer.style.cursor).toBe("crosshair");
  });

  it("takes the line away when Measure is turned off", async () => {
    await placing(P1, P2);

    await userEvent.click(measure());
    expect(eraseMeasure).toHaveBeenCalled();

    await userEvent.click(measure());
    expect(card()).not.toBeNull();
  });

  it("takes the line away when Select area takes over", async () => {
    await placing(P1, P2);

    await userEvent.click(selectArea());
    expect(eraseMeasure).toHaveBeenCalled();

    await userEvent.click(measure());
    expect(card()).not.toBeNull();
  });
});

describe("building a selection", () => {
  it("only listens to the map while Select area is on", async () => {
    const map = fakeMap();
    renderTools(map);
    expect(map.on).not.toHaveBeenCalled();

    await userEvent.click(selectArea());
    const [[event, handler]] = map.on.mock.calls;
    expect(event).toBe("click");

    await userEvent.click(selectArea());
    expect(map.off).toHaveBeenCalledWith("click", handler);
  });

  it("adds the footprint or component under a click, once", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());

    clickMap(map, BOUNDARY);
    clickMap(map, PUMPHOUSE);
    clickMap(map, BOUNDARY);

    expect(selectedRows().map((row) => row.textContent)).toEqual([
      "Project Boundary",
      "Proposed Pumphouse",
    ]);
    expect(screen.getByText("2")).toBeDefined();
    expect(infoShown()).toBe(false);
  });

  it("adds nothing where there is no footprint or component", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());

    clickMap(map, null);

    expect(infoShown()).toBe(true);
  });

  it("leaves a click on a project dot to the dot", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());

    clickMap(map, BOUNDARY, true);

    expect(infoShown()).toBe(true);
  });

  it("shows Clear all and What's here once something is selected", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    expect(screen.queryByRole("button", { name: "Clear all" })).toBeNull();

    clickMap(map, BOUNDARY);

    expect(button("Clear all")).toBeDefined();
    expect(button("What’s here")).toBeDefined();
  });

  it("toggles a row's highlight by clicking its name", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    clickMap(map, BOUNDARY);
    clickMap(map, PUMPHOUSE);

    const name = button("Proposed Pumphouse");
    await userEvent.click(name);
    expect(name.getAttribute("aria-pressed")).toBe("true");
    expect(button("Project Boundary").getAttribute("aria-pressed")).toBe("false");

    await userEvent.click(name);
    expect(name.getAttribute("aria-pressed")).toBe("false");
  });

  it("removes one row with its ×, leaving Select area on", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    clickMap(map, BOUNDARY);
    clickMap(map, PUMPHOUSE);

    await userEvent.click(button("Remove Project Boundary"));
    expect(selectedRows().map((row) => row.textContent)).toEqual(["Proposed Pumphouse"]);

    await userEvent.click(button("Remove Proposed Pumphouse"));
    expect(infoShown()).toBe(true);
    expect(selectArea().getAttribute("aria-pressed")).toBe("true");
  });

  it("clears every row and turns Select area off with Clear all, leaving clicks to Identify", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    const [[, handler]] = map.on.mock.calls;
    clickMap(map, BOUNDARY);
    clickMap(map, PUMPHOUSE);

    await userEvent.click(button("Clear all"));

    expect(selectArea().getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("heading", { name: "Selected" })).toBeNull();
    expect(infoShown()).toBe(false);
    expect(map.off).toHaveBeenCalledWith("click", handler);
  });

  it("hands focus to the Select area button when Clear all closes the panel", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    clickMap(map, BOUNDARY);

    button("Clear all").focus();
    await userEvent.keyboard("{Enter}");

    expect(selectArea().getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(selectArea());
  });

  it("starts an empty selection when Select area is turned on after Clear all", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    clickMap(map, BOUNDARY);
    await userEvent.click(button("Clear all"));

    await userEvent.click(selectArea());
    expect(selectArea().getAttribute("aria-pressed")).toBe("true");
    expect(infoShown()).toBe(true);

    clickMap(map, PUMPHOUSE);
    expect(selectedRows().map((row) => row.textContent)).toEqual(["Proposed Pumphouse"]);
  });

  it("discards the selection when Select area is turned off", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    clickMap(map, BOUNDARY);

    await userEvent.click(selectArea());
    await userEvent.click(selectArea());

    expect(infoShown()).toBe(true);
  });

  it("discards the selection when Measure takes over", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    clickMap(map, BOUNDARY);

    await userEvent.click(measure());
    await userEvent.click(selectArea());

    expect(infoShown()).toBe(true);
  });
});

describe("selecting an uploaded feature", () => {
  it("adds it under a click, named by its layer, once", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());

    clickMap(map, WELL);
    clickMap(map, BOUNDARY);
    clickMap(map, WELL);

    expect(selectedRows().map((row) => row.textContent)).toEqual([
      "My wells",
      "Project Boundary",
    ]);
  });

  it("adds nothing for a feature its layer's data does not hold", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());

    clickMap(map, { kind: "imported", layerId: "wells", id: 99 });

    expect(infoShown()).toBe(true);
  });

  it("outlines it while selected, and takes the outline away with its ×", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    clickMap(map, BOUNDARY);
    expect(drawn.showImportedSelection).not.toHaveBeenCalled();

    clickMap(map, WELL);
    expect(drawn.showImportedSelection).toHaveBeenLastCalledWith(map, [WELL_SITE]);

    await userEvent.click(button("Remove My wells"));
    expect(selectedRows().map((row) => row.textContent)).toEqual(["Project Boundary"]);
    expect(drawn.hideImportedSelection).toHaveBeenCalledWith(map);
  });

  it("highlights it in gold while its row is clicked", async () => {
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    clickMap(map, WELL);

    await userEvent.click(button("My wells"));
    expect(drawn.showHighlight).toHaveBeenCalledWith(map, {
      objectName: null,
      featureId: null,
      geometry: WELL_SITE,
    });

    await userEvent.click(button("My wells"));
    expect(drawn.hideHighlight).toHaveBeenCalledWith(map);
  });

  it("leaves the selection when its layer is deleted", async () => {
    const map = fakeMap();
    const { rerender } = renderTools(map);
    await userEvent.click(selectArea());
    clickMap(map, WELL);
    clickMap(map, BOUNDARY);

    const stored = imported.layers;
    imported.layers = [];
    try {
      rerender();
      expect(selectedRows().map((row) => row.textContent)).toEqual(["Project Boundary"]);
    } finally {
      imported.layers = stored;
    }
  });

  it("is searched with by id, beside the EAO selection", async () => {
    search.mockResolvedValue([]);
    const map = fakeMap();
    renderTools(map);
    await userEvent.click(selectArea());
    clickMap(map, WELL);
    clickMap(map, BOUNDARY);

    await userEvent.click(button("What’s here"));

    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ selection: ["{F1}"], imported_selection: [7] }),
    );
  });
});

describe("What's here", () => {
  it("searches the switched-on layers with the selection", async () => {
    await withResults();

    expect(search).toHaveBeenCalledWith({
      selection: ["{F1}"],
      imported_selection: [],
      catalogue: [CARIBOU],
      hosted: [PIP],
      imported: ["wells"],
    });
  });

  it("groups the results by layer, each with its count, and leaves out layers with nothing", async () => {
    await withResults();

    expect(within(group("Caribou Herd Locations for BC")).getAllByRole("listitem").map((row) => row.textContent))
      .toEqual(["Groundhog", "Wells Gray South"]);
    expect(group("Caribou Herd Locations for BC").textContent).toContain("(2)");
    expect(group("Profiles of Indigenous People \\(PIP\\)").textContent).toContain("(1)");
    expect(screen.queryByRole("heading", { name: /My wells/ })).toBeNull();
    // Features, not layers.
    expect(screen.getByRole("status").textContent).toBe("3 features found.");
  });

  it("leaves only Clear all once What's here has answered", async () => {
    await withResults();

    expect(screen.queryByRole("button", { name: "What’s here" })).toBeNull();
    expect(button("Clear all")).toBeDefined();
  });

  it("says when nothing was found", async () => {
    await withResults([RESULTS[2]]);

    expect(screen.getByText(/Nothing on the layers/)).toBeDefined();
  });

  it("collapses and expands each group on its own", async () => {
    await withResults();
    const caribou = within(group("Caribou Herd Locations for BC")).getByRole("button", {
      name: /^Caribou Herd Locations for BC/,
    });

    await userEvent.click(caribou);
    expect(caribou.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Groundhog" })).toBeNull();
    expect(button("Adams Lake Indian Band")).toBeDefined();

    await userEvent.click(caribou);
    expect(button("Groundhog")).toBeDefined();
  });

  it("toggles a result's highlight, one row at a time", async () => {
    await withResults();

    await userEvent.click(button("Groundhog"));
    expect(button("Groundhog").getAttribute("aria-pressed")).toBe("true");

    await userEvent.click(button("Adams Lake Indian Band"));
    expect(button("Groundhog").getAttribute("aria-pressed")).toBe("false");
    expect(button("Adams Lake Indian Band").getAttribute("aria-pressed")).toBe("true");

    await userEvent.click(button("Adams Lake Indian Band"));
    expect(button("Adams Lake Indian Band").getAttribute("aria-pressed")).toBe("false");
  });

  it("shares the one highlight with the Selected list", async () => {
    await withResults();

    await userEvent.click(button("Groundhog"));
    await userEvent.click(button("Project Boundary"));

    expect(button("Groundhog").getAttribute("aria-pressed")).toBe("false");
    expect(button("Project Boundary").getAttribute("aria-pressed")).toBe("true");
  });

  it("opens a result's details from its info icon", async () => {
    await withResults();

    await userEvent.click(button("Details of Wells Gray South"));

    expect(screen.getByTestId("result-info").textContent).toBe(`${CARIBOU}.2`);
  });

  it("removes a result with its ×, and an emptied group with it", async () => {
    await withResults();

    await userEvent.click(button("Details of Adams Lake Indian Band"));
    await userEvent.click(button("Remove Adams Lake Indian Band"));

    expect(screen.queryByRole("heading", { name: /Profiles of Indigenous People/ })).toBeNull();
    expect(screen.queryByTestId("result-info")).toBeNull();
    expect(group("Caribou Herd Locations for BC").textContent).toContain("(2)");
  });

  it("clears a whole group with its Clear", async () => {
    await withResults();

    await userEvent.click(button("Clear Caribou Herd Locations for BC"));

    expect(screen.queryByRole("heading", { name: /Caribou/ })).toBeNull();
    expect(button("Adams Lake Indian Band")).toBeDefined();
  });

  it("resets everything and turns Select area off with Clear all", async () => {
    await withResults();
    await userEvent.click(button("Groundhog"));

    await userEvent.click(button("Clear all"));

    expect(screen.queryByRole("heading", { name: "Selected from layers" })).toBeNull();
    expect(selectArea().getAttribute("aria-pressed")).toBe("false");
  });

  it("discards the results when the selection changes", async () => {
    const map = await withResults();

    clickMap(map, PUMPHOUSE);

    expect(screen.queryByRole("heading", { name: "Selected from layers" })).toBeNull();
    expect(button("What’s here")).toBeDefined();
  });

  it("says so when a layer could not be searched", async () => {
    await withResults([
      { ...RESULTS[0], status: "error", features: [], error: "Took too long." },
    ]);

    expect(within(group("Caribou Herd Locations for BC")).getByText("Took too long.")).toBeDefined();
  });

  it("says when nothing is switched on to search, without asking", async () => {
    const [visible, shown] = [layers.visibleIds, imported.shownIds];
    layers.visibleIds = new Set();
    imported.shownIds = new Set();
    try {
      const map = fakeMap();
      renderTools(map);
      await userEvent.click(selectArea());
      clickMap(map, BOUNDARY);

      await userEvent.click(button("What’s here"));

      expect(search).not.toHaveBeenCalled();
      expect(screen.getByText(/Switch on a layer/)).toBeDefined();
      expect(button("What’s here")).toBeDefined();
    } finally {
      layers.visibleIds = visible;
      imported.shownIds = shown;
    }
  });
});
