// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, waitFor } from "@testing-library/react";
import { isPendingId } from "@/api/pendingIds";
import { toAppliedLayer, useAppliedLayers } from "@/api/useAppliedLayers";
import type { CatalogueLayer } from "@/api/useCatalogueSearch";
import { epicMapQueryKey } from "@/utils/queryKeys";
import {
  deferred,
  flush,
  pending,
  renderWithClient,
} from "./support/hookHarness";

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));
vi.mock("@/widget/MapWidgetContext", () => ({ useMapWidget: () => ({ api }) }));

const KEY = epicMapQueryKey("users", "me", "layers");

const row = (id: number, extra = {}) => ({
  id,
  source: "bcdc",
  package_id: `pkg-${id}`,
  object_name: `WHSE_TEST.LAYER_${id}`,
  display_name: `Layer ${id}`,
  opacity: 100,
  sort_order: id,
  ...extra,
});

const roads = toAppliedLayer(row(1));
const rivers = toAppliedLayer(row(2, { opacity: 60 }));

const catalogue = (
  id: number,
  extra: Partial<CatalogueLayer> = {},
): CatalogueLayer => ({
  id: `cat-pkg-${id}`,
  packageId: `pkg-${id}`,
  objectName: `WHSE_TEST.LAYER_${id}`,
  name: `Layer ${id}`,
  lastUpdated: "2025-03-01",
  description: "Lakes and wetlands",
  metadataUrl: null,
  ...extra,
});

const render = (layers = [roads, rivers]) =>
  renderWithClient(() => useAppliedLayers(), [[KEY, layers]]);

beforeEach(() => {
  vi.resetAllMocks();
  api.get.mockImplementation(pending);
});

describe("switching a layer on", () => {
  it("adds it last under a stand-in id, then takes the saved row id", async () => {
    const post = deferred<{ data: unknown }>();
    api.post.mockReturnValue(post.promise);
    const { result } = render();
    const lakes = catalogue(3);

    act(() => result.current.applyLayer(lakes, 75));

    await waitFor(() =>
      expect(result.current.layers.at(-1)).toEqual({
        ...lakes,
        appliedId: expect.any(Number),
        opacity: 75,
      }),
    );
    expect(isPendingId(result.current.layers[2].appliedId)).toBe(true);
    expect(result.current.pendingIds).toEqual(new Set([lakes.id]));
    expect(api.post).toHaveBeenCalledWith("/users/me/layers", {
      package_id: "pkg-3",
      object_name: "WHSE_TEST.LAYER_3",
      display_name: "Layer 3",
      description: "Lakes and wetlands",
      last_updated: "2025-03-01",
      opacity: 75,
    });

    await act(async () =>
      post.resolve({ data: row(42, { package_id: "pkg-3" }) }),
    );

    await waitFor(() => expect(result.current.pendingIds.size).toBe(0));
    expect(result.current.layers.at(-1)).toEqual({
      ...lakes,
      appliedId: 42,
      opacity: 75,
    });
  });

  it("sends a missing date as null", async () => {
    api.post.mockReturnValue(pending());
    const { result } = render();

    act(() =>
      result.current.applyLayer(catalogue(3, { lastUpdated: "" }), 100),
    );

    await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
    expect(api.post.mock.calls[0][1]).toMatchObject({ last_updated: null });
  });

  it("keeps a switch made while the list is still loading", async () => {
    const load = deferred<{ data: unknown }>();
    api.get.mockReturnValueOnce(load.promise);
    api.post.mockImplementation(pending);
    const { result, queryClient } = renderWithClient(() => useAppliedLayers());
    await waitFor(() => expect(api.get).toHaveBeenCalledOnce());

    act(() => result.current.applyLayer(catalogue(3), 100));
    await waitFor(() => expect(result.current.layers).toHaveLength(1));
    await act(async () => load.resolve({ data: [] }));
    await flush();

    expect(
      queryClient.getQueryData<{ id: string }[]>(KEY)?.map(({ id }) => id),
    ).toEqual(["cat-pkg-3"]);
  });

  it("takes it back out when refused", async () => {
    const post = deferred<never>();
    api.post.mockReturnValue(post.promise);
    const { result } = render();

    act(() => result.current.applyLayer(catalogue(3), 100));
    await waitFor(() => expect(result.current.layers).toHaveLength(3));
    await act(async () => post.reject(new Error("refused")));

    await waitFor(() => expect(result.current.layers).toEqual([roads, rivers]));
    expect(result.current.pendingIds.size).toBe(0);
  });

  it("sends nothing for a dataset with no layer to draw", async () => {
    const { result } = render();

    act(() =>
      result.current.applyLayer(catalogue(3, { objectName: null }), 100),
    );
    await flush();

    expect(api.post).not.toHaveBeenCalled();
    expect(result.current.layers).toEqual([roads, rivers]);
  });
});

describe("switching a layer off", () => {
  it("drops it at once, and puts it back when refused", async () => {
    const remove = deferred<never>();
    api.delete.mockReturnValue(remove.promise);
    const { result } = render();

    act(() => result.current.removeLayer(roads.id));

    await waitFor(() => expect(result.current.layers).toEqual([rivers]));
    expect(result.current.pendingIds).toEqual(new Set([roads.id]));
    expect(api.delete).toHaveBeenCalledWith("/users/me/layers/1");

    await act(async () => remove.reject(new Error("refused")));

    await waitFor(() => expect(result.current.layers).toEqual([roads, rivers]));
    expect(result.current.pendingIds.size).toBe(0);
  });

  it("leaves alone a layer still being switched on, and one it does not hold", async () => {
    const { result } = render([{ ...roads, appliedId: -1 }]);

    act(() => {
      result.current.removeLayer(roads.id);
      result.current.removeLayer("cat-pkg-99");
    });
    await flush();

    expect(api.delete).not.toHaveBeenCalled();
    expect(result.current.layers).toHaveLength(1);
  });
});

describe("refetching", () => {
  it("waits for the last switch in flight before asking again", async () => {
    const first = deferred<{ data: unknown }>();
    const second = deferred<unknown>();
    api.post.mockReturnValue(first.promise);
    api.delete.mockReturnValue(second.promise);
    const { result } = render();

    act(() => result.current.applyLayer(catalogue(3), 100));
    act(() => result.current.removeLayer(rivers.id));
    await waitFor(() => expect(api.delete).toHaveBeenCalledOnce());

    await act(async () =>
      first.resolve({ data: row(42, { package_id: "pkg-3" }) }),
    );
    await flush();
    expect(api.get).not.toHaveBeenCalled();

    await act(async () => second.resolve({}));
    await waitFor(() => expect(api.get).toHaveBeenCalledOnce());
  });

  it("keeps the details the server row lacks", async () => {
    const lakes = {
      ...toAppliedLayer(row(3)),
      lastUpdated: "2025-03-01",
      description: "Lakes",
    };
    api.get.mockResolvedValue({
      data: [row(3, { display_name: "Lakes (renamed)" })],
    });
    const { result } = render([lakes]);

    await act(async () => {
      await result.current.retry();
    });

    await waitFor(() =>
      expect(result.current.layers[0].name).toBe("Lakes (renamed)"),
    );
    expect(result.current.layers).toEqual([
      { ...lakes, name: "Lakes (renamed)" },
    ]);
  });

  it("keeps the slider's opacity while its save is still queued", async () => {
    api.get.mockResolvedValue({
      data: [row(1, { opacity: 100, display_name: "Roads (renamed)" })],
    });
    const { result, unmount } = render([roads]);

    act(() => result.current.saveOpacity(roads.id, 40));
    await act(async () => {
      await result.current.retry();
    });

    await waitFor(() =>
      expect(result.current.layers[0].name).toBe("Roads (renamed)"),
    );
    expect(result.current.layers[0].opacity).toBe(40);
    unmount();
  });
});
