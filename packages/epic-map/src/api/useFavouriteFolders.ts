import { useCallback, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isPendingId, nextPendingId } from "@/api/pendingIds";
import { FAVOURITES_KEY } from "@/api/useFavouriteLayers";
import { useOptimisticList } from "@/api/useOptimisticList";
import { epicMapQueryKey } from "@/utils/queryKeys";
import { useMapWidget } from "@/widget/MapWidgetContext";

const FOLDERS_PATH = "/users/me/favourites/folders";

// Not under FAVOURITES_KEY: keys match by prefix, so a favourites refetch would refetch folders too.
export const FOLDERS_KEY = epicMapQueryKey("users", "me", "favourite-folders");

interface FavouriteFolderResponse {
  id: number;
  name: string;
  is_collapsed: boolean;
  sort_order: number;
}

export interface FavouriteFolder {
  /** Primary key of the row, and what every folder call addresses. */
  folderId: number;
  name: string;
  isCollapsed: boolean;
}

/** What an unnamed folder is called, matching the fallback map-api applies. */
export const DEFAULT_FOLDER_NAME = "Untitled folder";

export const CREATE_FOLDER_ERROR = "Couldn’t create your folder. Try again.";

const folderName = (name: string) => name.trim() || DEFAULT_FOLDER_NAME;

export const toFavouriteFolder = (
  row: FavouriteFolderResponse,
): FavouriteFolder => ({
  folderId: row.id,
  name: row.name,
  isCollapsed: row.is_collapsed,
});

/**
 * The folders the signed-in user has filed their favourites into, newest first.
 *
 * Every change writes the cache first, so a rename or a chevron lands under the
 * pointer rather than after a round trip. A refused call puts the folder back.
 */
export const useFavouriteFolders = () => {
  const { api } = useMapWidget();
  const queryClient = useQueryClient();
  // Why the last folder change was rolled back, until the next one succeeds.
  const [saveError, setSaveError] = useState<string | null>(null);

  const {
    items: folders,
    isPending,
    error,
    retry,
    update,
    begin,
    rollback,
    invalidate,
  } = useOptimisticList<FavouriteFolder>(FOLDERS_KEY, async (signal) => {
    const response = await api.get<FavouriteFolderResponse[]>(FOLDERS_PATH, {
      signal,
    });
    return response.data.map(toFavouriteFolder);
  });

  const { mutateAsync: createMutate } = useMutation({
    mutationFn: async ({ name }: { name: string; pendingId: number }) => {
      const response = await api.post<FavouriteFolderResponse>(FOLDERS_PATH, {
        name,
      });
      return response.data;
    },
    // Prepended, matching where map-api puts it.
    onMutate: ({ name, pendingId }) =>
      begin((list) => [
        { folderId: pendingId, name: folderName(name), isCollapsed: false },
        ...list,
      ]),
    onSuccess: (row, { pendingId }) => {
      setSaveError(null);
      update((list) =>
        list.map((folder) =>
          folder.folderId === pendingId ? toFavouriteFolder(row) : folder,
        ),
      );
    },
    onError: (_error, _name, snapshot) => {
      rollback(snapshot);
      setSaveError(CREATE_FOLDER_ERROR);
    },
    onSettled: invalidate,
  });

  const { mutate: updateMutate } = useMutation({
    mutationFn: async ({
      folderId,
      body,
    }: {
      folderId: number;
      body: { name?: string; is_collapsed?: boolean };
    }) => {
      await api.patch(`${FOLDERS_PATH}/${folderId}`, body);
    },
    onMutate: ({ folderId, body }) =>
      begin((list) =>
        list.map((folder) =>
          folder.folderId === folderId
            ? {
                ...folder,
                ...(body.name !== undefined && { name: folderName(body.name) }),
                ...(body.is_collapsed !== undefined && {
                  isCollapsed: body.is_collapsed,
                }),
              }
            : folder,
        ),
      ),
    onSuccess: () => setSaveError(null),
    onError: (_error, _variables, snapshot) => {
      rollback(snapshot);
      setSaveError("Couldn’t save your folder change.");
    },
    onSettled: invalidate,
  });

  const { mutate: deleteMutate } = useMutation({
    mutationFn: async (folderId: number) => {
      await api.delete(`${FOLDERS_PATH}/${folderId}`);
    },
    onMutate: (folderId) =>
      begin((list) => list.filter((folder) => folder.folderId !== folderId)),
    onSuccess: () => setSaveError(null),
    onError: (_error, _folderId, snapshot) => {
      rollback(snapshot);
      setSaveError("Couldn’t ungroup your folder.");
    },
    onSettled: () => {
      invalidate();
      // The layers inside came back out to the top level.
      queryClient.invalidateQueries({ queryKey: FAVOURITES_KEY });
    },
  });

  /** The pending id at once; `saved` the real id, or null if refused. */
  const createFolder = useCallback(
    (name: string) => {
      // Its own id, so a second folder in flight is not overwritten by this.
      const pendingId = nextPendingId();
      // A refusal is already rolled back and reported by onError.
      const saved = createMutate({ name, pendingId }).then(
        (row) => row.id,
        () => null,
      );
      return { pendingId, saved };
    },
    [createMutate],
  );

  const renameFolder = useCallback(
    (folderId: number, name: string) => {
      // A folder still waiting on its POST has no row id to rename yet.
      if (isPendingId(folderId)) return;
      updateMutate({ folderId, body: { name } });
    },
    [updateMutate],
  );

  const setFolderCollapsed = useCallback(
    (folderId: number, isCollapsed: boolean) => {
      if (isPendingId(folderId)) return;
      updateMutate({ folderId, body: { is_collapsed: isCollapsed } });
    },
    [updateMutate],
  );

  const deleteFolder = useCallback(
    (folderId: number) => {
      if (isPendingId(folderId)) return;
      deleteMutate(folderId);
    },
    [deleteMutate],
  );

  const clearSaveError = useCallback(() => setSaveError(null), []);

  return {
    folders,
    isPending,
    error,
    retry,
    createFolder,
    renameFolder,
    setFolderCollapsed,
    deleteFolder,
    saveError,
    clearSaveError,
  };
};
