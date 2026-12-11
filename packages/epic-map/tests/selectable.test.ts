import { describe, expect, it, vi } from "vitest";
import { importedStyleLayerIds } from "@/components/Layers/layerUtils";
import { selectableAt } from "@/components/MapTools/selectable";
import { WIDGET_ID_PREFIX } from "@/utils/config";
import { EAO_OBJECT_NAME, localLayerId } from "@/utils/localLayers";

const eaoId = (specId: string) =>
  `${WIDGET_ID_PREFIX}local-${localLayerId(EAO_OBJECT_NAME)}-${specId}`;
const EAO = [eaoId("footprint-fill"), eaoId("point")];
const WELLS = importedStyleLayerIds("wells");
const ROADS = importedStyleLayerIds("roads");

const fakeMap = (hits: object[], hidden: readonly string[] = []) => ({
  getStyle: () => ({
    layers: ["basemap-roads", ...EAO, ...WELLS, ...ROADS].map((id) => ({ id })),
  }),
  getLayer: (id: string) => ({ id }),
  getLayoutProperty: (id: string) => (hidden.includes(id) ? "none" : "visible"),
  queryRenderedFeatures: vi.fn<(box: unknown, options: unknown) => object[]>(
    () => hits,
  ),
});

const at = (map: ReturnType<typeof fakeMap>) =>
  selectableAt(map as never, { x: 1, y: 1 } as never, 5);

const eao = (properties: object) => ({ layer: { id: EAO[0] }, properties });
const wells = (id: unknown) => ({
  layer: { id: WELLS[0] },
  id,
  properties: {},
});

describe("what a Select area click adds", () => {
  it("asks the drawn EAO and uploaded layers, in a box around the click", () => {
    const map = fakeMap([]);

    selectableAt(map as never, { x: 10, y: 20 } as never, 5);

    expect(map.queryRenderedFeatures).toHaveBeenCalledWith(
      [
        [5, 15],
        [15, 25],
      ],
      { layers: [...EAO, ...WELLS, ...ROADS] },
    );
  });

  it("skips a switched-off uploaded layer", () => {
    const map = fakeMap([], ROADS);

    at(map);

    expect(map.queryRenderedFeatures).toHaveBeenCalledWith(expect.anything(), {
      layers: [...EAO, ...WELLS],
    });
  });

  it("asks nothing while nothing selectable is drawn", () => {
    const map = fakeMap([], [...EAO, ...WELLS, ...ROADS]);

    expect(at(map)).toBeNull();
    expect(map.queryRenderedFeatures).not.toHaveBeenCalled();
  });

  it("answers with the topmost EAO feature's id and label", () => {
    const map = fakeMap([
      eao({ feature_id: "{A1}", label: " Proposed Pumphouse " }),
      eao({ feature_id: "{F1}", label: "Project Boundary" }),
    ]);

    expect(at(map)).toEqual({
      kind: "eao",
      featureId: "{A1}",
      label: "Proposed Pumphouse",
    });
  });

  it("names an EAO feature with no label", () => {
    const map = fakeMap([eao({ feature_id: "{A1}", label: null })]);

    expect(at(map)).toMatchObject({ label: "Unnamed feature" });
  });

  it("answers with an uploaded feature on top, by layer and id", () => {
    const map = fakeMap([wells(7), eao({ feature_id: "{F1}" })]);

    expect(at(map)).toEqual({ kind: "imported", layerId: "wells", id: 7 });
  });

  it("takes an EAO feature over an uploaded one beneath it", () => {
    const map = fakeMap([
      eao({ feature_id: "{F1}", label: "Boundary" }),
      wells(7),
    ]);

    expect(at(map)).toMatchObject({ kind: "eao", featureId: "{F1}" });
  });

  it("skips features with no usable id, and answers null where nothing was hit", () => {
    expect(at(fakeMap([eao({}), wells(undefined)]))).toBeNull();
    expect(at(fakeMap([]))).toBeNull();
  });
});
