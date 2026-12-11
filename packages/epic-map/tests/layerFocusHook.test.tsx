// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, waitFor } from "@testing-library/react";
import { AxiosError, type AxiosResponse } from "axios";
import type { Map as MapLibreMap } from "maplibre-gl";
import { UNREACHABLE_MESSAGE, useLayerFocus } from "@/api/useLayerFocus";
import {
  FOCUS_FLY_MS,
  FOCUS_MAX_ZOOM,
  FOCUS_PADDING_PX,
  MIN_ZOOM,
  WMS_MIN_ZOOM,
} from "@/utils/config";
import { deferred, flush, renderWithClient } from "./support/hookHarness";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/widget/MapWidgetContext", () => ({ useMapWidget: () => ({ api }) }));

const LAYER = "cat-pkg-1";
const OBJECT = "WHSE_TEST.LAYER_1";
const BOUNDS = [-124, 48, -123, 49];

const fakeMap = (zoom: number | undefined = 5) => {
  const map = {
    getCenter: () => ({ lng: -123.4, lat: 48.4 }),
    cameraForBounds: vi.fn(() => ({ center: [-123.5, 48.5], zoom })),
    easeTo: vi.fn(),
  };
  return map as typeof map & MapLibreMap;
};

const status = (code: number) =>
  new AxiosError("failed", "ERR_BAD_RESPONSE", undefined, undefined, {
    status: code,
  } as AxiosResponse);

const render = () => renderWithClient(() => useLayerFocus());

beforeEach(() => {
  vi.resetAllMocks();
});

describe("focusing a layer", () => {
  it("asks for the feature nearest the centre and flies to it", async () => {
    const get = deferred<{ data: unknown }>();
    api.get.mockReturnValue(get.promise);
    const map = fakeMap(12);
    const { result } = render();

    act(() => result.current.focusLayer(LAYER, OBJECT, map, 4));

    await waitFor(() =>
      expect(result.current.focusPendingIds).toEqual(new Set([LAYER])),
    );
    expect(api.get).toHaveBeenCalledWith(
      `/catalogue/layers/${OBJECT}/nearest-feature`,
      {
        params: { lon: -123.4, lat: 48.4 },
      },
    );

    await act(async () => get.resolve({ data: { bounds: BOUNDS } }));

    await waitFor(() => expect(result.current.focusPendingIds.size).toBe(0));
    expect(map.cameraForBounds).toHaveBeenCalledWith(BOUNDS, {
      padding: FOCUS_PADDING_PX,
      maxZoom: FOCUS_MAX_ZOOM,
    });
    expect(map.easeTo).toHaveBeenCalledWith({
      center: [-123.5, 48.5],
      zoom: 12,
      duration: FOCUS_FLY_MS,
    });
  });

  it.each([
    ["the layer's own floor", 9, 9],
    ["the WMS floor while the layer's is unknown", undefined, WMS_MIN_ZOOM],
    ["the map floor for a layer with none", null, MIN_ZOOM],
  ])("never lands below %s", async (_label, minZoom, floor) => {
    api.get.mockResolvedValue({ data: { bounds: BOUNDS } });
    const map = fakeMap(2);
    const { result } = render();

    act(() => result.current.focusLayer(LAYER, OBJECT, map, minZoom));

    await waitFor(() => expect(map.easeTo).toHaveBeenCalledOnce());
    expect(map.easeTo.mock.calls[0][0]).toMatchObject({ zoom: floor });
  });

  it("stays put when the bounds give no camera", async () => {
    api.get.mockResolvedValue({ data: { bounds: BOUNDS } });
    const map = fakeMap();
    map.cameraForBounds.mockReturnValue(undefined as never);
    const { result } = render();

    act(() => result.current.focusLayer(LAYER, OBJECT, map));

    await waitFor(() => expect(map.cameraForBounds).toHaveBeenCalledOnce());
    await waitFor(() => expect(result.current.focusPendingIds.size).toBe(0));
    expect(map.easeTo).not.toHaveBeenCalled();
  });

  it("ignores a second press while the first is out", async () => {
    api.get.mockReturnValue(deferred().promise);
    const map = fakeMap();
    const { result } = render();

    act(() => result.current.focusLayer(LAYER, OBJECT, map));
    await waitFor(() =>
      expect(result.current.focusPendingIds.has(LAYER)).toBe(true),
    );
    act(() => result.current.focusLayer(LAYER, OBJECT, map));
    await flush();

    expect(api.get).toHaveBeenCalledOnce();
  });
});

describe("a press that does not move the map", () => {
  it.each([
    [
      "a layer with nothing published",
      status(404),
      "This layer publishes nothing to zoom to",
    ],
    ["a server error", status(502), UNREACHABLE_MESSAGE],
    ["no answer at all", new Error("Network Error"), UNREACHABLE_MESSAGE],
  ])("says why for %s", async (_label, error, message) => {
    api.get.mockRejectedValue(error);
    const map = fakeMap();
    const { result } = render();

    act(() => result.current.focusLayer(LAYER, OBJECT, map));

    await waitFor(() =>
      expect(result.current.focusErrors).toEqual({ [LAYER]: message }),
    );
    expect(result.current.focusPendingIds.size).toBe(0);
    expect(map.easeTo).not.toHaveBeenCalled();
  });

  it("clears the message when pressed again", async () => {
    api.get
      .mockRejectedValueOnce(status(502))
      .mockReturnValueOnce(deferred().promise);
    const map = fakeMap();
    const { result } = render();

    act(() => result.current.focusLayer(LAYER, OBJECT, map));
    await waitFor(() =>
      expect(result.current.focusErrors[LAYER]).toBeDefined(),
    );
    act(() => result.current.focusLayer(LAYER, OBJECT, map));

    await waitFor(() => expect(result.current.focusErrors).toEqual({}));
  });
});
