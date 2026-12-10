import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Map as MapLibreMap } from "maplibre-gl";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Box } from "@mui/material";
import {
  MapWidgetProvider,
  type MapWidgetContextValue,
} from "@/widget/MapWidgetContext";
import { createApiClient } from "@/utils/apiClient";
import { containWheel } from "@/utils/scroll";
import { createPublicClient } from "@/utils/publicClient";
import { createTileRequestAuthorizer } from "@/utils/tileAuth";
import { decodeHostIdentity, type HostIdentity } from "@/utils/identity";
import { FiltersProvider } from "@/components/Filters/FiltersContext";
import MapSearchBar from "@/components/MapSearchBar";
import MapSurface from "@/components/MapSurface";
import { newClientId } from "@/utils/clientId";
import type { MapFeature, MapWidgetError, MapWidgetProps } from "@/types";

/**
 * MUI's `sx` reads a bare number below 1 as a percentage, which would quietly
 * turn `height={0.5}` into `50%`. Normalise here so the prop means what its type
 * says: number = pixels, string = verbatim.
 */
const toCssSize = (value: string | number): string =>
  typeof value === "number" ? `${value}px` : value;

/**
 * The embeddable EPIC map.
 *
 * Everything it needs arrives through props. It adds no router, no auth client
 * and no theme of its own; it renders into whatever container the host gives it.
 */
export const MapWidget = ({
  apiBaseUrl,
  getAccessToken,
  projectId,
  initialExtent,
  basemapStyles,
  height = "100%",
  onFeatureSelect,
  onError,
}: MapWidgetProps) => {
  // Hosts commonly pass inline callbacks, whose identity changes every render.
  // Keeping them in a ref lets the axios instance and the context value stay
  // stable while still calling the host's current function — so a token is never
  // read from a stale closure.
  const callbacks = useRef({ getAccessToken, onFeatureSelect, onError });
  callbacks.current = { getAccessToken, onFeatureSelect, onError };

  const handleFeatureSelect = useCallback(
    (feature: MapFeature) => callbacks.current.onFeatureSelect?.(feature),
    [],
  );
  const handleError = useCallback(
    (error: MapWidgetError) => callbacks.current.onError?.(error),
    [],
  );

  // Reads the same token the API calls use, and returns only the display claims
  // out of it. Defined here because this is the one place that legitimately holds
  // getAccessToken — nothing downstream gets to see the token.
  const readHostIdentity =
    useCallback(async (): Promise<HostIdentity | null> => {
      try {
        return decodeHostIdentity(await callbacks.current.getAccessToken());
      } catch {
        // The host has no token to give. Nothing to display; not an error worth
        // interrupting the host over.
        return null;
      }
    }, []);

  // Built here, and for the same reason as readHostIdentity above: this is one
  // of the two places that may hold getAccessToken. What it decides - which
  // URLs may carry the token - is a security control, so it lives in
  // utils/tileAuth with tests on it rather than inline here.
  //
  // useMemo rather than useState: MapLibre reads transformRequest once, when
  // the map is constructed, so this has to keep its identity or MapSurface
  // rebuilds the entire map on every render.
  const authorizeTileRequest = useMemo(
    () =>
      createTileRequestAuthorizer(apiBaseUrl, () =>
        callbacks.current.getAccessToken(),
      ),
    [apiBaseUrl],
  );

  const api = useMemo(
    () =>
      createApiClient({
        apiBaseUrl,
        getAccessToken: () => callbacks.current.getAccessToken(),
        onError: handleError,
      }),
    [apiBaseUrl, handleError],
  );

  const publicApi = useMemo(
    () => createPublicClient({ onError: handleError }),
    [handleError],
  );

  const [clientId] = useState(() => newClientId());

  // The map instance, held here rather than in MapSurface because the search
  // field in the bar above it has to fly the camera and drop a marker, and the
  // two are siblings.
  const [map, setMap] = useState<MapLibreMap | null>(null);

  // Which project's panel is open, held here for the same reason: the search
  // opens it and the map draws it.
  const [selectedProjectId, setSelectedProjectId] = useState<number | null>(
    null,
  );

  const contextValue = useMemo<MapWidgetContextValue>(
    () => ({
      apiBaseUrl,
      clientId,
      api,
      publicApi,
      readHostIdentity,
      authorizeTileRequest,
      config: {
        projectId,
        initialExtent,
        basemapStyles,
        onFeatureSelect: handleFeatureSelect,
        onError: handleError,
      },
    }),
    [
      apiBaseUrl,
      clientId,
      api,
      publicApi,
      readHostIdentity,
      authorizeTileRequest,
      projectId,
      initialExtent,
      basemapStyles,
      handleFeatureSelect,
      handleError,
    ],
  );

  // A wheel the widget cannot use is cancelled, so the host page never scrolls.
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!rootRef.current) return undefined;
    return containWheel(rootRef.current);
  }, []);

  // The widget's own QueryClient, nested inside whatever the host already has.
  // One per widget instance, created lazily so it survives re-renders.
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: 1, refetchOnWindowFocus: false },
        },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <MapWidgetProvider value={contextValue}>
        <Box
          ref={rootRef}
          sx={{
            // Sizes to its container: no viewport units, no position: fixed.
            position: "relative",
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
            width: "100%",
            height: toCssSize(height),
            minWidth: 0,
            minHeight: 0,
          }}
        >
          {/* One provider over both: the filter controls are in the bar, and
              the message saying their combination matches nothing is drawn
              over the map. */}
          <FiltersProvider>
            <MapSearchBar map={map} onProjectSelect={setSelectedProjectId} />
            <Box sx={{ flex: 1, minHeight: 0 }}>
              <MapSurface
                onMapReady={setMap}
                selectedProjectId={selectedProjectId}
                onProjectSelect={setSelectedProjectId}
              />
            </Box>
          </FiltersProvider>
        </Box>
      </MapWidgetProvider>
    </QueryClientProvider>
  );
};
