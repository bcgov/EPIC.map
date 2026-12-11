// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, waitFor } from "@testing-library/react";
import type { CatalogueLayer } from "@/api/useCatalogueSearch";
import { isPendingId } from "@/api/pendingIds";
import {
  FAVOURITES_KEY,
  toFavouriteLayer,
  useFavouriteLayers,
} from "@/api/useFavouriteLayers";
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

const row = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  source: "bcdc",
  package_id: `pkg-${id}`,
  object_name: `WHSE_TEST.LAYER_${id}`,
  display_name: `Layer ${id}`,
  folder_id: null,
  sort_order: id,
  ...extra,
});

const roads = toFavouriteLayer(row(1));
const rivers = toFavouriteLayer(row(2, { folder_id: 7 }));

const caribou: CatalogueLayer = {
  id: "cat-pkg-9",
  packageId: "pkg-9",
  objectName: "WHSE_TEST.CARIBOU",
  name: "Caribou",
  lastUpdated: "",
  description: "Herds.",
  metadataUrl: null,
};

const render = (favourites = [roads, rivers]) =>
  renderWithClient(() => useFavouriteLayers(), [[FAVOURITES_KEY, favourites]]);

beforeEach(() => {
  vi.resetAllMocks();
  // A settled change refetches; left unanswered, so it cannot hide what the cache holds.
  api.get.mockImplementation(pending);
});

describe("starring a layer", () => {
  it("lists it first while the request is out, then takes its row id", async () => {
    const post = deferred<{ data: ReturnType<typeof row> }>();
    api.post.mockReturnValue(post.promise);
    const { result } = render();

    act(() => result.current.addFavourite(caribou));

    await waitFor(() => expect(result.current.favourites).toHaveLength(3));
    const starred = result.current.favourites[0];
    expect(starred).toMatchObject({
      id: caribou.id,
      folderId: null,
      restricted: false,
    });
    expect(isPendingId(starred.favouriteId)).toBe(true);
    expect(result.current.pendingIds.has(caribou.id)).toBe(true);
    expect(api.post).toHaveBeenCalledWith("/users/me/favourites", {
      package_id: "pkg-9",
      object_name: "WHSE_TEST.CARIBOU",
      display_name: "Caribou",
      description: "Herds.",
      last_updated: null,
    });

    await act(async () =>
      post.resolve({ data: row(42, { package_id: "pkg-9" }) }),
    );

    await waitFor(() => expect(result.current.pendingIds.size).toBe(0));
    expect(result.current.favourites[0].favouriteId).toBe(42);
  });

  it("puts the list back when the request is refused", async () => {
    const post = deferred<never>();
    api.post.mockReturnValue(post.promise);
    const { result } = render();

    act(() => result.current.addFavourite(caribou));
    await waitFor(() => expect(result.current.favourites).toHaveLength(3));
    await act(async () => post.reject(new Error("refused")));

    await waitFor(() =>
      expect(result.current.favourites).toEqual([roads, rivers]),
    );
    expect(result.current.pendingIds.size).toBe(0);
  });

  it("sends nothing for a dataset with nothing to draw", async () => {
    const { result } = render();

    act(() => result.current.addFavourite({ ...caribou, objectName: null }));
    await flush();

    expect(api.post).not.toHaveBeenCalled();
    expect(result.current.favourites).toEqual([roads, rivers]);
  });
});

describe("unstarring a layer", () => {
  it("drops it while the request is out, and puts it back when refused", async () => {
    const remove = deferred<never>();
    api.delete.mockReturnValue(remove.promise);
    const { result } = render();

    act(() => result.current.removeFavourite(roads.id));

    await waitFor(() => expect(result.current.favourites).toEqual([rivers]));
    expect(api.delete).toHaveBeenCalledWith("/users/me/favourites/1");
    expect(result.current.pendingIds.has(roads.id)).toBe(true);

    await act(async () => remove.reject(new Error("refused")));

    await waitFor(() =>
      expect(result.current.favourites).toEqual([roads, rivers]),
    );
    expect(result.current.pendingIds.size).toBe(0);
  });

  it("leaves a given favourite and one still being saved alone", async () => {
    const given = { ...roads, restricted: true };
    const saving = { ...rivers, favouriteId: -5 };
    const { result } = render([given, saving]);

    act(() => {
      result.current.removeFavourite(given.id);
      result.current.removeFavourite(saving.id);
    });
    await flush();

    expect(api.delete).not.toHaveBeenCalled();
    expect(result.current.favourites).toEqual([given, saving]);
  });
});

describe("filing a favourite", () => {
  it("moves it to the front of its new folder, and back when refused", async () => {
    const patch = deferred<never>();
    api.patch.mockReturnValue(patch.promise);
    const { result } = render();

    let sent = false;
    act(() => {
      sent = result.current.moveFavourite(rivers.id, null);
    });

    expect(sent).toBe(true);
    await waitFor(() =>
      expect(result.current.favourites[0]).toMatchObject({
        id: rivers.id,
        folderId: null,
      }),
    );
    expect(api.patch).toHaveBeenCalledWith("/users/me/favourites/2", {
      folder_id: null,
    });

    await act(async () => patch.reject(new Error("refused")));

    await waitFor(() =>
      expect(result.current.favourites).toEqual([roads, rivers]),
    );
  });

  it("refetches once the move settles", async () => {
    api.patch.mockResolvedValue({ data: row(2, { folder_id: null }) });
    const { result } = render();

    act(() => {
      result.current.moveFavourite(rivers.id, null);
    });

    await waitFor(() => expect(api.get).toHaveBeenCalledOnce());
  });

  it("sends nothing for a move that changes nothing or has no row to address", async () => {
    const saving = { ...roads, favouriteId: -5 };
    const { result } = render([saving, rivers]);

    expect(result.current.moveFavourite(rivers.id, 7)).toBe(false);
    expect(result.current.moveFavourite(saving.id, 7)).toBe(false);
    expect(result.current.moveFavourite(rivers.id, -3)).toBe(false);
    await flush();
    expect(api.patch).not.toHaveBeenCalled();
  });
});

describe("refetching after a change", () => {
  it("waits for the last of two stars in flight, then fetches once", async () => {
    const first = deferred<{ data: ReturnType<typeof row> }>();
    const second = deferred<{ data: ReturnType<typeof row> }>();
    api.post
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result } = render();

    act(() => result.current.addFavourite(caribou));
    act(() =>
      result.current.addFavourite({
        ...caribou,
        id: "cat-pkg-8",
        packageId: "pkg-8",
      }),
    );
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));

    await act(async () =>
      first.resolve({ data: row(42, { package_id: "pkg-9" }) }),
    );
    await flush();
    expect(api.get).not.toHaveBeenCalled();

    await act(async () =>
      second.resolve({ data: row(43, { package_id: "pkg-8" }) }),
    );
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
  });

  it("keeps the details a layer was starred with when the server has none", async () => {
    const starred = {
      ...roads,
      description: "Roads.",
      lastUpdated: "2024-01-02",
    };
    api.get.mockResolvedValue({
      data: [row(1, { description: null, display_name: "Roads (renamed)" })],
    });
    const { result } = render([starred]);

    await act(async () => {
      await result.current.retry();
    });

    await waitFor(() =>
      expect(result.current.favourites[0].name).toBe("Roads (renamed)"),
    );
    expect(result.current.favourites[0]).toMatchObject({
      description: "Roads.",
      lastUpdated: "2024-01-02",
    });
  });
});
