// @vitest-environment jsdom
//
// A secured row switches on SGW's raster, never the hosted PIP that shares its
// object name, and nothing at all without the host's SGW root.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const showRasterLayer = vi.fn();
const showLocalVectorLayer = vi.fn();
const localStyleAsked = vi.fn();

const state = { root: "https://test.apps.gov.bc.ca/ext/sgw" as string | null };

vi.mock("@/api/useAppliedLayers", () => ({
  useAppliedLayers: () => ({
    layers: [],
    isPending: false,
    error: null,
    pendingIds: new Set(),
    retry: vi.fn(),
    applyLayer: vi.fn(),
    removeLayer: vi.fn(),
    saveOpacity: vi.fn(),
  }),
}));
vi.mock("@/api/useLayerFocus", () => ({
  UNREACHABLE_MESSAGE: "unreachable",
  useLayerFocus: () => ({
    focusLayer: vi.fn(),
    focusPendingIds: new Set(),
    focusErrors: {},
  }),
}));
vi.mock("@/api/useLayerMinZooms", () => ({
  useLayerMinZooms: () => ({}),
}));
vi.mock("@/api/useFavouriteLayers", () => ({
  useFavouriteLayers: () => ({
    favourites: [],
    isPending: false,
    error: null,
    pendingIds: new Set(),
    retry: vi.fn(),
    addFavourite: vi.fn(),
    removeFavourite: vi.fn(),
    moveFavourite: vi.fn(),
  }),
}));
vi.mock("@/api/useFavouriteFolders", () => ({
  useFavouriteFolders: () => ({
    folders: [],
    isPending: false,
    error: null,
    retry: vi.fn(),
    createFolder: vi.fn(),
    renameFolder: vi.fn(),
    setFolderCollapsed: vi.fn(),
    deleteFolder: vi.fn(),
    saveError: null,
    clearSaveError: vi.fn(),
  }),
}));
vi.mock("@/api/useImportedLayers", () => ({
  useImportedLayers: () => ({
    layers: [],
    isPending: false,
    error: null,
    retry: vi.fn(),
    addLayer: vi.fn(),
    updateLayer: vi.fn(),
    deleteLayer: vi.fn(),
  }),
  useLayerUploads: () => ({
    uploads: [],
    startUpload: vi.fn(),
    cancelUpload: vi.fn(),
    retryUpload: vi.fn(),
    dismissUpload: vi.fn(),
  }),
}));
vi.mock("@/components/Layers/UserLayers/useImportedLayersOnMap", () => ({
  useImportedLayersOnMap: () => ({
    failedIds: new Set(),
    retryFeatures: vi.fn(),
  }),
}));
vi.mock("@/api/useLocalLayerStyle", () => ({
  useLocalLayerStyle: (objectName: string | null) => {
    localStyleAsked(objectName);
    return { data: undefined };
  },
  useLocalLayerFloors: () => ({}),
}));
vi.mock("@/widget/MapWidgetContext", () => ({
  useMapWidget: () => ({
    apiBaseUrl: "https://map-api.example.invalid/api",
    secureGeoServerUrl: state.root,
  }),
}));
vi.mock("@/components/Layers/layerUtils", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  showRasterLayer: (...args: unknown[]) => showRasterLayer(...args),
  showLocalVectorLayer: (...args: unknown[]) => showLocalVectorLayer(...args),
}));
const NO_PROJECTS: never[] = [];
vi.mock("@/components/Filters/FiltersContext", () => ({
  useFilters: () => ({ visibleProjects: NO_PROJECTS }),
}));

const { LayersProvider, useLayers } =
  await import("@/components/Layers/LayersContext");
const { PIP_OBJECT_NAME } = await import("@/utils/localLayers");
const { securedLayerId } = await import("@/utils/securedLayers");

const SGW_PIP_ID = securedLayerId(PIP_OBJECT_NAME);

function SecuredRow() {
  const { visibleIds, toggleVisible } = useLayers();
  return (
    <button
      type="button"
      aria-pressed={visibleIds.has(SGW_PIP_ID)}
      onClick={() =>
        toggleVisible({ id: SGW_PIP_ID, objectName: PIP_OBJECT_NAME } as never)
      }
    >
      secured layer
    </button>
  );
}

const toggle = () => screen.getByRole("button", { name: "secured layer" });
const isOn = () => toggle().getAttribute("aria-pressed") === "true";

// The hosted-layer test's map: a loaded style, so drawing runs at once.
const map = {
  isStyleLoaded: () => true,
  getZoom: () => 9,
  getSource: () => undefined,
  getLayer: () => undefined,
  addSource: vi.fn(),
  addLayer: vi.fn(),
  removeLayer: vi.fn(),
  removeSource: vi.fn(),
  setLayoutProperty: vi.fn(),
  setPaintProperty: vi.fn(),
  setLayerZoomRange: vi.fn(),
  getStyle: () => ({ layers: [] }),
  on: vi.fn(),
  off: vi.fn(),
};

const renderRow = () =>
  render(
    <LayersProvider map={map as never}>
      <SecuredRow />
    </LayersProvider>,
  );

beforeEach(() => {
  state.root = "https://test.apps.gov.bc.ca/ext/sgw";
});

afterEach(() => {
  cleanup();
  showRasterLayer.mockClear();
  showLocalVectorLayer.mockClear();
  localStyleAsked.mockClear();
});

describe("a secured layer's row", () => {
  it("draws SGW's raster for the layer when switched on", async () => {
    renderRow();

    await userEvent.click(toggle());

    expect(isOn()).toBe(true);
    const [, layerId, tileUrl] = showRasterLayer.mock.calls.at(-1) ?? [];
    expect(layerId).toBe(SGW_PIP_ID);
    expect(tileUrl).toContain(
      "https://test.apps.gov.bc.ca/ext/sgw/geo.allgov?",
    );
    expect(tileUrl).toContain(`&LAYERS=${PIP_OBJECT_NAME}&`);
    expect(tileUrl).toContain("&STYLES=line");
  });

  it("never draws or styles the hosted PIP of the same name", async () => {
    renderRow();

    await userEvent.click(toggle());

    expect(showLocalVectorLayer).not.toHaveBeenCalled();
    expect(localStyleAsked).not.toHaveBeenCalledWith(PIP_OBJECT_NAME);
  });

  it("cannot be switched on without the host's SGW root", async () => {
    state.root = null;
    renderRow();

    await userEvent.click(toggle());

    expect(isOn()).toBe(false);
    expect(showRasterLayer).not.toHaveBeenCalled();
  });
});
