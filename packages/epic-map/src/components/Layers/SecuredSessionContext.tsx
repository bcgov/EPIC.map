import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { MapEventType, Map as MapLibreMap } from "maplibre-gl";
import {
  useQueries,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  useFavouriteLayers,
  type FavouriteLayer,
} from "@/api/useFavouriteLayers";
import { rasterLayerIdOfSource } from "@/components/Layers/layerUtils";
import {
  SGW_ACCESS_STALE_MS,
  SGW_RECHECK_MS,
  SGW_SIGN_IN_POLL_MS,
  SGW_SIGN_IN_TIMEOUT_MS,
} from "@/utils/config";
import { epicMapQueryKey } from "@/utils/queryKeys";
import {
  isSecuredLayerId,
  securedLayer,
  type SecuredLayerSpec,
} from "@/utils/securedLayers";
import {
  probeSgwLayer,
  sgwSchemaUrl,
  type SgwAccess,
  type SgwAccessResult,
  type SgwSchema,
} from "@/utils/sgw";
import { useMapWidget } from "@/widget/MapWidgetContext";

/** A secured layer's state: SGW's answer, or still asking. */
export type SecuredAccess = SgwAccess | "checking";

/** What is wrong with the layers on the map, worth a notice; null when nothing is. */
export type SecuredProblem = "expired" | "unreachable" | null;

export interface SecuredSessionValue {
  /** Whether the host gave an SGW root, without which no secured layer is offered. */
  available: boolean;
  /** Each secured favourite's state, by panel id. */
  access: Readonly<Record<string, SecuredAccess>>;
  /** Each readable secured layer's columns, by panel id. */
  schemas: Readonly<Record<string, SgwSchema>>;
  /** The worst state among secured layers on the map: expired before unreachable. */
  problem: SecuredProblem;
  /** A sign-in window is open and being waited on. */
  signingIn: boolean;
  /** The browser refused to open the sign-in window. */
  popupBlocked: boolean;
  /** Bumped after each recheck, sign-in included, so drawn layers refetch tiles. */
  reloadKey: number;
  /** Ask SGW again about every secured layer, then refetch drawn tiles. */
  recheck: () => void;
  /** Ask SGW again about one layer, at most once per SGW_RECHECK_MS. */
  recheckLayer: (layerId: string) => void;
  /** Record whether a secured layer is on the map. */
  setActive: (layerId: string, on: boolean) => void;
  /** Open SGW's login in a window and wait for the session; call from a click. */
  signIn: () => void;
}

export const SGW_QUERY_KEY = epicMapQueryKey("sgw");

/** One named window, so a second click reuses it instead of stacking logins. */
const SIGN_IN_WINDOW = "epic-map-sgw-sign-in";
const SIGN_IN_FEATURES = "popup,width=520,height=680";

const INERT: SecuredSessionValue = {
  available: false,
  access: {},
  schemas: {},
  problem: null,
  signingIn: false,
  popupBlocked: false,
  reloadKey: 0,
  recheck: () => {},
  recheckLayer: () => {},
  setActive: () => {},
  signIn: () => {},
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

const accessKey = (root: string | null, objectName: string) => [
  ...SGW_QUERY_KEY,
  "access",
  root,
  objectName,
];

/** Probes each secured favourite once per load, and brings an expired session back. */
export function SecuredSessionProvider({
  map,
  children,
}: {
  map: MapLibreMap | null;
  children: ReactNode;
}) {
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
      queryKey: accessKey(root, spec.objectName),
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

  const [reloadKey, setReloadKey] = useState(0);
  // Then refetch drawn tiles: those that failed while access was in doubt stay blank otherwise.
  const recheck = useCallback(() => {
    void queryClient
      .invalidateQueries({ queryKey: SGW_QUERY_KEY })
      .then(() => setReloadKey((key) => key + 1));
  }, [queryClient]);

  // Every failing tile reports, so one layer is asked about once a window, not once a tile.
  const lastChecked = useRef(new Map<string, number>());
  const recheckLayer = useCallback(
    (layerId: string) => {
      const spec = securedLayer(layerId);
      if (!spec || !root) return;
      const now = Date.now();
      if (now - (lastChecked.current.get(layerId) ?? 0) < SGW_RECHECK_MS) {
        return;
      }
      lastChecked.current.set(layerId, now);
      void queryClient.invalidateQueries(
        { queryKey: accessKey(root, spec.objectName) },
        { cancelRefetch: false },
      );
    },
    [queryClient, root],
  );

  // A secured tile that fails is the first sign the session has lapsed.
  useEffect(() => {
    if (!map) return;
    const onError = (event: MapEventType["error"] & { sourceId?: string }) => {
      // eslint-disable-next-line no-console -- MapLibre logs only while nothing listens; keep it logging.
      console.error(event.error);
      const layerId = event.sourceId
        ? rasterLayerIdOfSource(event.sourceId)
        : null;
      if (layerId && isSecuredLayerId(layerId)) recheckLayer(layerId);
    };
    map.on("error", onError);
    return () => {
      map.off("error", onError);
    };
  }, [map, recheckLayer]);

  const [active, setActiveIds] = useState<ReadonlySet<string>>(() => new Set());
  const setActive = useCallback((layerId: string, on: boolean) => {
    setActiveIds((current) => {
      if (current.has(layerId) === on) return current;
      const next = new Set(current);
      if (on) next.add(layerId);
      else next.delete(layerId);
      return next;
    });
  }, []);

  const problem = useMemo<SecuredProblem>(() => {
    const states = [...active].map((id) => access[id]);
    if (states.includes("expired")) return "expired";
    if (states.includes("unreachable")) return "unreachable";
    return null;
  }, [active, access]);

  const [signingIn, setSigningIn] = useState(false);
  // Bumped per click, so signing in again restarts the wait with a fresh deadline.
  const [signInAttempt, setSignInAttempt] = useState(0);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const popup = useRef<Window | null>(null);
  const signInLayer = useRef<SecuredLayerSpec | null>(null);

  const signIn = useCallback(() => {
    if (!root) return;
    // A layer the session failed on: its own answer is the one to watch.
    const target =
      layers.find(({ id }) => access[id] === "expired") ??
      layers.find(({ id }) => active.has(id)) ??
      layers[0];
    if (!target) return;

    // Synchronous with the click, or a popup blocker refuses it.
    const opened = window.open(
      sgwSchemaUrl(root, target.spec),
      SIGN_IN_WINDOW,
      SIGN_IN_FEATURES,
    );
    setPopupBlocked(!opened);
    if (!opened) return;
    try {
      opened.focus();
    } catch {
      // A window the login page has cut off cannot be focused from here.
    }
    popup.current = opened;
    signInLayer.current = target.spec;
    setSigningIn(true);
    setSignInAttempt((attempt) => attempt + 1);
  }, [root, layers, access, active]);

  // Polls rather than trusting the window, which the login page may cut off; signing in again stays on offer.
  useEffect(() => {
    const spec = signInLayer.current;
    if (!signingIn || !root || !spec) return;

    const deadline = Date.now() + SGW_SIGN_IN_TIMEOUT_MS;
    const controller = new AbortController();
    let done = false;
    let inFlight = false;

    const finish = (restored: boolean) => {
      done = true;
      if (restored) {
        try {
          popup.current?.close();
        } catch {
          // Already closed, or no longer ours to close.
        }
        recheck();
      }
      popup.current = null;
      setSigningIn(false);
    };

    const check = async () => {
      if (done || inFlight) return;
      if (Date.now() > deadline) {
        finish(false);
        return;
      }
      inFlight = true;
      const answer = await probeSgwLayer(root, spec, controller.signal, {
        checkLapse: false,
      }).catch(() => null);
      inFlight = false;
      if (done || !answer) return;
      // Denied still means the session is back; that layer is just not this user's.
      if (answer.access === "ok" || answer.access === "denied") finish(true);
    };

    const timer = window.setInterval(() => void check(), SGW_SIGN_IN_POLL_MS);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => {
      done = true;
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [signingIn, signInAttempt, root, recheck]);

  const value = useMemo<SecuredSessionValue>(
    () => ({
      available: Boolean(root),
      access,
      schemas,
      problem,
      signingIn,
      popupBlocked,
      reloadKey,
      recheck,
      recheckLayer,
      setActive,
      signIn,
    }),
    [
      root,
      access,
      schemas,
      problem,
      signingIn,
      popupBlocked,
      reloadKey,
      recheck,
      recheckLayer,
      setActive,
      signIn,
    ],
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
