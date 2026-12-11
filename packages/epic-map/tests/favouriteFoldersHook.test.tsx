// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, waitFor } from "@testing-library/react";
import {
  CREATE_FOLDER_ERROR,
  DEFAULT_FOLDER_NAME,
  FOLDERS_KEY,
  useFavouriteFolders,
  type FavouriteFolder,
} from "@/api/useFavouriteFolders";
import { FAVOURITES_KEY } from "@/api/useFavouriteLayers";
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

const wildfire: FavouriteFolder = {
  folderId: 7,
  name: "Wildfire",
  isCollapsed: false,
};
const caribou: FavouriteFolder = {
  folderId: 8,
  name: "Caribou",
  isCollapsed: true,
};

const render = (folders = [wildfire, caribou]) =>
  renderWithClient(
    () => useFavouriteFolders(),
    [
      [FOLDERS_KEY, folders],
      [FAVOURITES_KEY, []],
    ],
  );

beforeEach(() => {
  vi.resetAllMocks();
  api.get.mockImplementation(pending);
});

describe("creating a folder", () => {
  it("lists it first under a stand-in id, then swaps in the saved row", async () => {
    const post = deferred<{ data: unknown }>();
    api.post.mockReturnValue(post.promise);
    const { result } = render();

    let created!: { pendingId: number; saved: Promise<number | null> };
    act(() => {
      created = result.current.createFolder("  ");
    });

    await waitFor(() =>
      expect(result.current.folders[0]).toEqual({
        folderId: created.pendingId,
        name: DEFAULT_FOLDER_NAME,
        isCollapsed: false,
      }),
    );
    expect(api.post).toHaveBeenCalledWith("/users/me/favourites/folders", {
      name: "  ",
    });

    await act(async () =>
      post.resolve({
        data: {
          id: 9,
          name: DEFAULT_FOLDER_NAME,
          is_collapsed: false,
          sort_order: 0,
        },
      }),
    );

    await expect(created.saved).resolves.toBe(9);
    expect(result.current.folders.map(({ folderId }) => folderId)).toEqual([
      9, 7, 8,
    ]);
  });

  it("takes it back out and says why when refused", async () => {
    const post = deferred<never>();
    api.post.mockReturnValue(post.promise);
    const { result } = render();

    let created!: { pendingId: number; saved: Promise<number | null> };
    act(() => {
      created = result.current.createFolder("Roads");
    });
    await waitFor(() => expect(result.current.folders).toHaveLength(3));
    await act(async () => post.reject(new Error("refused")));

    await expect(created.saved).resolves.toBeNull();
    expect(result.current.folders).toEqual([wildfire, caribou]);
    expect(result.current.saveError).toBe(CREATE_FOLDER_ERROR);
  });
});

describe("changing a folder", () => {
  it("renames it at once, trimmed, and puts the name back when refused", async () => {
    const patch = deferred<never>();
    api.patch.mockReturnValue(patch.promise);
    const { result } = render();

    act(() => result.current.renameFolder(7, "  Fire  "));

    await waitFor(() => expect(result.current.folders[0].name).toBe("Fire"));
    expect(api.patch).toHaveBeenCalledWith("/users/me/favourites/folders/7", {
      name: "  Fire  ",
    });

    await act(async () => patch.reject(new Error("refused")));

    await waitFor(() =>
      expect(result.current.folders).toEqual([wildfire, caribou]),
    );
    expect(result.current.saveError).toBe("Couldn’t save your folder change.");
  });

  it("refetches once a change settles", async () => {
    api.patch.mockResolvedValue({});
    const { result } = render();

    act(() => result.current.renameFolder(7, "Fire"));

    await waitFor(() => expect(api.get).toHaveBeenCalledOnce());
  });

  it("collapses it at once and clears an earlier error once saved", async () => {
    api.patch
      .mockRejectedValueOnce(new Error("refused"))
      .mockResolvedValueOnce({});
    const { result } = render();

    act(() => result.current.renameFolder(7, "Fire"));
    await waitFor(() => expect(result.current.saveError).not.toBeNull());

    act(() => result.current.setFolderCollapsed(7, true));

    await waitFor(() => expect(result.current.saveError).toBeNull());
    expect(result.current.folders[0].isCollapsed).toBe(true);
    expect(api.patch).toHaveBeenLastCalledWith(
      "/users/me/favourites/folders/7",
      {
        is_collapsed: true,
      },
    );
  });

  it("sends nothing for a folder still being created", async () => {
    const { result } = render([{ ...wildfire, folderId: -4 }]);

    act(() => {
      result.current.renameFolder(-4, "Fire");
      result.current.setFolderCollapsed(-4, true);
      result.current.deleteFolder(-4);
    });
    await flush();

    expect(api.patch).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });
});

describe("ungrouping a folder", () => {
  it("drops it at once, and puts it back and says why when refused", async () => {
    const remove = deferred<never>();
    api.delete.mockReturnValue(remove.promise);
    const { result } = render();

    act(() => result.current.deleteFolder(7));

    await waitFor(() => expect(result.current.folders).toEqual([caribou]));
    expect(api.delete).toHaveBeenCalledWith("/users/me/favourites/folders/7");

    await act(async () => remove.reject(new Error("refused")));

    await waitFor(() =>
      expect(result.current.folders).toEqual([wildfire, caribou]),
    );
    expect(result.current.saveError).toBe("Couldn’t ungroup your folder.");
  });

  it("refreshes the favourites, whose layers come back out to the top level", async () => {
    api.delete.mockResolvedValue({});
    const { result, queryClient } = render();

    act(() => result.current.deleteFolder(7));

    await waitFor(() =>
      expect(queryClient.getQueryState(FAVOURITES_KEY)?.isInvalidated).toBe(
        true,
      ),
    );
  });
});
