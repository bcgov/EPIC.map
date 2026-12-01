import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  type ReactNode,
} from "react";
import {
  useQueries,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  useFavouriteLayers,
  type FavouriteLayer,
} from "@/api/useFavouriteLayers";
import { SGW_ACCESS_STALE_MS } from "@/utils/config";
import { epicMapQueryKey } from "@/utils/queryKeys";
import { isSecuredLayerId, securedLayer } from "@/utils/securedLayers";
import {
  probeSgwLayer,
  type SgwAccess,
  type SgwAccessResult,
  type SgwSchema,
} from "@/utils/sgw";
import { useMapWidget } from "@/widget/MapWidgetContext";

/** A secured layer's state: SGW's answer, or still asking. */
export type SecuredAccess = SgwAccess | "checking";

export interface SecuredSessionValue {
  /** Whether the host gave an SGW root, without which no secured layer is offered. */
  available: boolean;
  /** Each secured favourite's state, by panel id. */
  access: Readonly<Record<string, SecuredAccess>>;
  /** Each readable secured layer's columns, by panel id. */
  schemas: Readonly<Record<string, SgwSchema>>;
  /** Ask SGW again about every secured layer. */
  recheck: () => void;
}

export const SGW_QUERY_KEY = epicMapQueryKey("sgw");

const INERT: SecuredSessionValue = {
  available: false,
  access: {},
  schemas: {},
  recheck: () => {},
};

const SecuredSessionContext = createContext<SecuredSessionValue>(INERT);

/** Rows shown until access says otherwise: login and outage states keep theirs, with a hint. */
const SHOWN: ReadonlySet<SecuredAccess> = new Set([
  "ok",
  "expired",
  "unreachable",
]);

/** The favourites the panel lists: a secured row only once SGW says the user may have it. */
export const shownFavourites = (
  favourites: readonly FavouriteLayer[],
  session: Pick<SecuredSessionValue, "available" | "access">,
): readonly FavouriteLayer[] => {
  if (!favourites.some(({ id }) => isSecuredLayerId(id))) return favourites;
  return favourites.filter(({ id }) => {
    if (!isSecuredLayerId(id)) return true;
    const access = session.access[id];
    return session.available && access !== undefined && SHOWN.has(access);
  });
};

/** Module-level so useQueries can keep the combined answers referentially stable. */
const answersOf = (results: UseQueryResult<SgwAccessResult>[]) =>
  results.map(({ data }) => data);

/** Probes each secured favourite once per load and shares the answers. */
export function SecuredSessionProvider({ children }: { children: ReactNode }) {
  const { secureGeoServerUrl: root } = useMapWidget();
  const { favourites } = useFavouriteLayers();
  const queryClient = useQueryClient();

  // Only the layers this user was given, so an environment with none asks SGW nothing.
  const layers = useMemo(
    () =>
      root
        ? favourites.flatMap(({ id }) => {
            const spec = securedLayer(id);
            return spec ? [{ id, spec }] : [];
          })
        : [],
    [root, favourites],
  );

  const answers = useQueries({
    queries: layers.map(({ spec }) => ({
      queryKey: [...SGW_QUERY_KEY, "access", root, spec.objectName],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        probeSgwLayer(root as string, spec, signal),
      staleTime: SGW_ACCESS_STALE_MS,
      retry: false,
    })),
    combine: answersOf,
  });

  const access = useMemo(() => {
    const next: Record<string, SecuredAccess> = {};
    layers.forEach(({ id }, index) => {
      next[id] = answers[index]?.access ?? "checking";
    });
    return next;
  }, [layers, answers]);

  const schemas = useMemo(() => {
    const next: Record<string, SgwSchema> = {};
    layers.forEach(({ id }, index) => {
      const schema = answers[index]?.schema;
      if (schema) next[id] = schema;
    });
    return next;
  }, [layers, answers]);

  const recheck = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: SGW_QUERY_KEY });
  }, [queryClient]);

  const value = useMemo(
    () => ({ available: Boolean(root), access, schemas, recheck }),
    [root, access, schemas, recheck],
  );

  return (
    <SecuredSessionContext.Provider value={value}>
      {children}
    </SecuredSessionContext.Provider>
  );
}

/** The secured layers' state; inert outside a provider, so nothing secured is offered. */
export const useSecuredSession = (): SecuredSessionValue =>
  useContext(SecuredSessionContext);
