import { useMemo } from "react";
import type { Geometry } from "geojson";
import {
  useQueries,
  useQuery,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  SGW_QUERY_KEY,
  useSecuredSession,
} from "@/components/Layers/SecuredSessionContext";
import type { MapExtent } from "@/types";
import { METADATA_STALE_MS, SGW_ACCESS_STALE_MS } from "@/utils/config";
import type { SecuredLayerSpec } from "@/utils/securedLayers";
import {
  fetchSgwFeatures,
  geometryBounds,
  sgwGeometryUrl,
  sgwIdentifyUrl,
  type SgwFeature,
} from "@/utils/sgw";
import { useMapWidget } from "@/widget/MapWidgetContext";

/** One secured layer to identify, with the columns it may be asked for. */
export interface SecuredIdentifyLayer {
  layerId: string;
  spec: SecuredLayerSpec;
  properties: readonly string[];
}

/** One secured layer's answer to a click. */
export interface SecuredFeaturesAnswer {
  status: "pending" | "found" | "error";
  features: readonly SgwFeature[];
  retrying: boolean;
  retry: () => void;
}

/** A lapsed session is not an empty answer, so it fails the query and asks the session to look. */
class SessionLapsed extends Error {}

const NO_FEATURES: readonly SgwFeature[] = [];

/** Module-level so useQueries can keep the combined results referentially stable. */
const resultsOf = (results: UseQueryResult<readonly SgwFeature[]>[]) =>
  results.map(({ data, isPending, isError, isFetching, refetch }) => ({
    data,
    isPending,
    isError,
    isFetching,
    refetch,
  }));

/**
 * What each secured layer has under a click, read from SGW in the browser.
 *
 * map-api cannot ask on the user's behalf: only the browser holds their session.
 */
export const useSecuredFeatures = (
  layers: readonly SecuredIdentifyLayer[],
  box: MapExtent | null,
): Readonly<Record<string, SecuredFeaturesAnswer>> => {
  const { secureGeoServerUrl: root } = useMapWidget();
  const { recheckLayer } = useSecuredSession();

  const results = useQueries({
    queries: layers.map(({ layerId, spec, properties }) => ({
      queryKey: [
        ...SGW_QUERY_KEY,
        "identify",
        root,
        spec.objectName,
        properties.join(","),
        ...(box ?? []),
      ],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const answer = await fetchSgwFeatures(
          sgwIdentifyUrl(root as string, spec, properties, box as MapExtent),
          signal,
        ).catch((error: unknown) => {
          // A lapsed session's login is unreadable cross-origin, so it fails as a network error.
          if (!signal.aborted) recheckLayer(layerId);
          throw error;
        });
        if (answer.status === "ok") return answer.features;
        if (answer.status === "expired") {
          recheckLayer(layerId);
          throw new SessionLapsed();
        }
        throw new Error("SGW did not answer");
      },
      enabled: Boolean(root && box),
      staleTime: METADATA_STALE_MS,
      retry: false,
    })),
    combine: resultsOf,
  });

  return useMemo(() => {
    const answers: Record<string, SecuredFeaturesAnswer> = {};
    layers.forEach(({ layerId }, index) => {
      const result = results[index];
      answers[layerId] = {
        status: result?.isError ? "error" : result?.data ? "found" : "pending",
        features: result?.data ?? NO_FEATURES,
        retrying: Boolean(result?.isError && result.isFetching),
        retry: () => void result?.refetch(),
      };
    });
    return answers;
  }, [layers, results]);
};

/** A selected secured feature, named as SGW can fetch its shape. */
export interface SecuredGeometryTarget {
  layerId: string;
  featureKey: string;
  spec: SecuredLayerSpec;
  geometryProperty: string;
  featureId: string;
}

export interface SecuredGeometry {
  layerId: string;
  featureKey: string;
  geometry: Geometry;
  bounds: MapExtent | null;
}

/** The selected feature's shape, for its highlight and zoom; fetched only once selected. */
export const useSecuredGeometry = (
  target: SecuredGeometryTarget | null,
): SecuredGeometry | null => {
  const { secureGeoServerUrl: root } = useMapWidget();

  const { data } = useQuery({
    queryKey: [
      ...SGW_QUERY_KEY,
      "geometry",
      root,
      target?.spec.objectName,
      target?.featureId,
    ],
    queryFn: async ({ signal }) => {
      if (!target || !root) return null;
      const answer = await fetchSgwFeatures(
        sgwGeometryUrl(
          root,
          target.spec,
          target.geometryProperty,
          target.featureId,
        ),
        signal,
      );
      if (answer.status !== "ok") throw new Error("SGW did not answer");
      return answer.features[0]?.geometry ?? null;
    },
    enabled: Boolean(root && target),
    // A shape changes when the warehouse reloads, not between clicks.
    staleTime: SGW_ACCESS_STALE_MS,
    retry: false,
  });

  return useMemo(() => {
    if (!target || !data) return null;
    return {
      layerId: target.layerId,
      featureKey: target.featureKey,
      geometry: data,
      bounds: geometryBounds(data),
    };
  }, [target, data]);
};
