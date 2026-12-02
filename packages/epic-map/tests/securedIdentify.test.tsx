// @vitest-environment jsdom
//
// A click over a secured layer is answered by SGW from the browser, never by
// map-api, which can't see these layers and would report an outage.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { PIP_OBJECT_NAME } from "@/utils/localLayers";
import { securedLayerId } from "@/utils/securedLayers";

const PIP_ID = securedLayerId(PIP_OBJECT_NAME);

const popup = vi.fn();
const metaDataAsked = vi.fn();
const metaDataRetry = vi.fn();
const securedAsked = vi.fn();
const securedRetry = vi.fn();

const state = {
  map: undefined as unknown,
  access: "ok",
  answer: {
    status: "error",
    features: [],
    retrying: false,
    retry: securedRetry,
  },
};

vi.mock("@/components/MetaData/MetaDataPopup", () => ({
  default: (props: Record<string, unknown>) => {
    popup(props);
    return null;
  },
}));
vi.mock("@/components/Projects/projectUtils", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hasProjectAt: () => false,
}));
vi.mock("@/components/Layers/LayersContext", () => ({
  useLayers: () => ({
    map: state.map,
    appliedLayers: [],
    favourites: [{ id: PIP_ID, name: "PIP", objectName: PIP_OBJECT_NAME }],
    visibleIds: new Set([PIP_ID]),
    belowFloorIds: new Set(),
    beyondReachIds: new Set(),
    layerFloors: {},
  }),
}));
vi.mock("@/components/Layers/UserLayers/ImportedLayersContext", () => ({
  useImportedLayersContext: () => ({ layers: [], shownIds: new Set<string>() }),
}));
vi.mock("@/components/Layers/SecuredSessionContext", () => ({
  useSecuredSession: () => ({
    access: { [PIP_ID]: state.access },
    schemas: {
      [PIP_ID]: {
        geometryProperty: "SHAPE",
        properties: [
          "CNSLTN_AREA_GUID",
          "CNSLTN_AREA_NAME",
          "CONTACT_NAME",
          "NOT_SHOWN",
        ],
      },
    },
  }),
}));
vi.mock("@/api/useMetaData", () => ({
  useMetaData: (layers: unknown) => {
    metaDataAsked(layers);
    return {
      byLayer: {},
      isError: false,
      retrying: new Set(),
      retry: metaDataRetry,
    };
  },
}));
vi.mock("@/api/useLocalLayerFeatures", () => ({
  useLocalLayerFeatures: () => ({}),
  localFeatureRef: () => "ref",
}));
vi.mock("@/api/useSecuredFeatures", () => ({
  useSecuredFeatures: (layers: { layerId: string }[]) => {
    securedAsked(layers);
    return Object.fromEntries(
      layers.map(({ layerId }) => [layerId, state.answer]),
    );
  },
  useSecuredGeometry: () => null,
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ getQueryData: () => undefined }),
}));

const { default: MetaDataControl } =
  await import("@/components/MetaData/MetaDataControl");

const fakeMap = () => ({
  on: vi.fn(),
  off: vi.fn(),
  getStyle: () => ({ layers: [] }),
  getLayer: () => undefined,
  queryRenderedFeatures: () => [],
  getCanvas: () => ({ style: {} }),
  getContainer: () => ({ clientWidth: 1200, clientHeight: 800 }),
  project: () => ({ x: 0, y: 0 }),
  unproject: () => ({ lng: -123, lat: 49 }),
  isStyleLoaded: () => true,
  getSource: () => undefined,
  removeLayer: vi.fn(),
  removeSource: vi.fn(),
});

const clickAt = (map: ReturnType<typeof fakeMap>) => {
  const handler = map.on.mock.calls.find((call) => call[0] === "click");
  act(() => {
    (handler![1] as (event: unknown) => void)({
      point: { x: 10, y: 10 },
      lngLat: { lng: -123, lat: 49 },
    });
  });
};

/** The props the popup was last rendered with. */
const lastPopup = () =>
  popup.mock.calls.at(-1)?.[0] as {
    rows: { layer: { id: string }; status: string; features: unknown[] }[];
    onRetry: (option: unknown) => void;
  };

beforeEach(() => {
  state.access = "ok";
  state.answer = {
    status: "error",
    features: [],
    retrying: false,
    retry: securedRetry,
  };
  state.map = fakeMap();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("identifying a secured layer", () => {
  it("asks SGW for the layer's readable columns, and map-api for nothing", () => {
    render(<MetaDataControl />);
    clickAt(state.map as ReturnType<typeof fakeMap>);

    const asked = securedAsked.mock.calls.at(-1)?.[0] as {
      layerId: string;
      properties: string[];
    }[];
    expect(asked.map(({ layerId }) => layerId)).toEqual([PIP_ID]);
    // PIP's whitelist, kept to what the schema has: never the whole schema.
    expect(asked[0].properties).toEqual([
      "CNSLTN_AREA_GUID",
      "CNSLTN_AREA_NAME",
      "CONTACT_NAME",
    ]);
    expect(
      metaDataAsked.mock.calls.every(([layers]) => (layers as []).length === 0),
    ).toBe(true);
  });

  it("lists the layer's row in the popup", () => {
    render(<MetaDataControl />);
    clickAt(state.map as ReturnType<typeof fakeMap>);

    expect(lastPopup().rows.map(({ layer }) => layer.id)).toEqual([PIP_ID]);
  });

  it("retries a failed answer from SGW, not map-api", () => {
    render(<MetaDataControl />);
    clickAt(state.map as ReturnType<typeof fakeMap>);
    const [row] = lastPopup().rows;

    lastPopup().onRetry({ row, feature: row.features[0] });

    expect(securedRetry).toHaveBeenCalled();
    expect(metaDataRetry).not.toHaveBeenCalled();
  });

  it("is not asked about while SGW has not vouched for it", () => {
    state.access = "expired";
    render(<MetaDataControl />);
    clickAt(state.map as ReturnType<typeof fakeMap>);

    const asked = securedAsked.mock.calls.at(-1)?.[0] as unknown[];
    expect(asked).toEqual([]);
    expect(popup).not.toHaveBeenCalled();
  });
});
