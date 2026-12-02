/**
 * DataBC's SiteMinder-protected GeoServer gateway (SGW).
 *
 * Restricted warehouse layers are read from it in the browser with the user's
 * own SiteMinder session cookie. Requests to it carry no headers at all: the
 * gateway refuses CORS preflights, and a custom header would trigger one.
 */

import type { Geometry, Position } from "geojson";
import type { MapExtent } from "@/types";
import { SGW_IDENTIFY_COUNT, wmsGetMapUrl } from "@/utils/config";

/** The host's SGW root as a comparable prefix, or null when it is absent or unusable. */
export const normaliseSgwRoot = (url?: string | null): string | null => {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  // The session cookie must never go anywhere but an https gateway path.
  if (parsed.protocol !== "https:" || parsed.search || parsed.hash) return null;
  if (parsed.username || parsed.password) return null;
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
};

/** What the user's session can do with one layer. */
export type SgwAccess = "ok" | "denied" | "expired" | "unreachable";

/** A layer's readable columns, as its DescribeFeatureType gives them. */
export interface SgwSchema {
  /** The geometry column, or null if the schema names none. */
  geometryProperty: string | null;
  /** Every other column, minus the layer's excluded ones, in warehouse order. */
  properties: string[];
}

export interface SgwAccessResult {
  access: SgwAccess;
  schema: SgwSchema | null;
}

/** The parts of a layer spec an SGW request needs. */
export interface SgwLayerRef {
  objectName: string;
  workspace: string;
  exclude: readonly string[];
}

/** One SGW answer, reduced to what classifying it needs. */
export interface SgwResponse {
  type: ResponseType;
  status: number;
  contentType: string;
  text: string;
}

const workspaceUrl = (root: string, layer: SgwLayerRef) =>
  `${root}/${layer.workspace}`;

/** GetMap tiles from the layer's workspace, named bare: SGW has no `pub:` namespace. */
export const sgwWmsTileUrl = (
  root: string,
  layer: SgwLayerRef & { style?: string | null },
): string =>
  wmsGetMapUrl(workspaceUrl(root, layer), layer.objectName) +
  // By name only: SGW refuses a style sent in the URL.
  (layer.style ? `&STYLES=${encodeURIComponent(layer.style)}` : "");

/** The layer's columns as JSON: the load-time access check, and the schema identify needs. */
export const sgwSchemaUrl = (root: string, layer: SgwLayerRef): string =>
  `${workspaceUrl(root, layer)}?` +
  new URLSearchParams({
    service: "WFS",
    version: "2.0.0",
    request: "DescribeFeatureType",
    typeNames: layer.objectName,
    outputFormat: "application/json",
  }).toString();

/** A one-feature read, asked only when the schema answer was neither ok nor a login. */
export const sgwTiebreakUrl = (root: string, layer: SgwLayerRef): string =>
  `${workspaceUrl(root, layer)}?` +
  new URLSearchParams({
    service: "WFS",
    version: "1.0.0",
    request: "GetFeature",
    typeName: layer.objectName,
    maxFeatures: "1",
    outputFormat: "application/json",
  }).toString();

/** GET with the session cookie, no headers, and redirects left visible in case a login carries CORS. */
export const sgwFetch = async (
  url: string,
  signal?: AbortSignal,
): Promise<SgwResponse> => {
  const response = await fetch(url, {
    credentials: "include",
    redirect: "manual",
    signal,
  });
  // An opaque redirect has no readable body.
  const text = response.type === "opaqueredirect" ? "" : await response.text();
  return {
    type: response.type,
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    text,
  };
};

const isLogin = ({ type, status, contentType }: SgwResponse) =>
  type === "opaqueredirect" || (status === 200 && contentType.includes("html"));

/** A layer the session may not read: GeoServer reports it as unknown, or the gateway refuses outright. */
const isRefusal = ({ status, contentType, text }: SgwResponse) =>
  status === 401 ||
  status === 403 ||
  (status === 200 && contentType.includes("xml") && /unknown/i.test(text));

/** Read a DescribeFeatureType JSON answer, or null when it is not one. */
export const parseSgwSchema = (
  text: string,
  exclude: readonly string[],
): SgwSchema | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const featureType = (
    parsed as {
      featureTypes?: {
        properties?: { name?: unknown; type?: unknown }[];
      }[];
    }
  )?.featureTypes?.[0];
  if (!featureType || !Array.isArray(featureType.properties)) return null;

  let geometryProperty: string | null = null;
  const properties: string[] = [];
  for (const { name, type } of featureType.properties) {
    if (typeof name !== "string") continue;
    if (typeof type === "string" && type.startsWith("gml:")) {
      geometryProperty ??= name;
    } else if (!exclude.includes(name)) {
      properties.push(name);
    }
  }
  return { geometryProperty, properties };
};

/** Classify a schema answer; null means it needs the tiebreak to tell. */
export const classifySchemaResponse = (
  response: SgwResponse,
  exclude: readonly string[],
): SgwAccessResult | null => {
  if (isLogin(response)) return { access: "expired", schema: null };
  if (response.status === 200 && response.contentType.includes("json")) {
    const schema = parseSgwSchema(response.text, exclude);
    return schema
      ? { access: "ok", schema }
      : { access: "unreachable", schema: null };
  }
  if (isRefusal(response)) return { access: "denied", schema: null };
  // A 500 page is what GeoServer gives a JSON schema request for a layer it hides.
  return null;
};

/** Classify the tiebreak: an unknown layer is a hidden one, anything else is the gateway. */
export const classifyTiebreakResponse = (response: SgwResponse): SgwAccess => {
  if (isLogin(response)) return "expired";
  if (isRefusal(response)) return "denied";
  return "unreachable";
};

/** Whether SGW answered at all; an opaque request resolves for any answer, readable or not. */
const sgwAnswered = (url: string, signal?: AbortSignal): Promise<boolean> =>
  fetch(url, { mode: "no-cors", credentials: "include", signal }).then(
    () => true,
    () => false,
  );

/** Work out what the session can do with a layer, and its schema when it can read it. */
export const probeSgwLayer = async (
  root: string,
  layer: SgwLayerRef,
  signal?: AbortSignal,
  // The sign-in poll only waits for ok, so it skips the extra request.
  { checkLapse = true }: { checkLapse?: boolean } = {},
): Promise<SgwAccessResult> => {
  const url = sgwSchemaUrl(root, layer);
  try {
    const first = classifySchemaResponse(
      await sgwFetch(url, signal),
      layer.exclude,
    );
    if (first) return first;
    const access = classifyTiebreakResponse(
      await sgwFetch(sgwTiebreakUrl(root, layer), signal),
    );
    return { access, schema: null };
  } catch (error) {
    if (signal?.aborted) throw error;
    // SiteMinder's login redirect has no CORS headers, so a lapsed session fails like a dropped connection.
    const lapsed = checkLapse && (await sgwAnswered(url, signal));
    if (signal?.aborted) throw error;
    return { access: lapsed ? "expired" : "unreachable", schema: null };
  }
};

/** The columns identify asks for: the layer's whitelist where it has one, else all it may read. */
export const identifyProperties = (
  schema: SgwSchema,
  whitelist: readonly string[] | null,
): string[] =>
  whitelist
    ? whitelist.filter((name) => schema.properties.includes(name))
    : schema.properties;

/** Features in a lon/lat box, attributes only; no columns is refused, as SGW would then send all, excluded ones too. */
export const sgwIdentifyUrl = (
  root: string,
  layer: SgwLayerRef,
  properties: readonly string[],
  [west, south, east, north]: MapExtent,
): string => {
  if (properties.length === 0) {
    throw new Error(`No readable columns to ask ${layer.objectName} for`);
  }
  return (
    `${workspaceUrl(root, layer)}?` +
    new URLSearchParams({
      service: "WFS",
      version: "2.0.0",
      request: "GetFeature",
      typeNames: layer.objectName,
      propertyName: properties.join(","),
      srsName: "EPSG:4326",
      // GeoServer reads a bare EPSG:4326 as lon/lat, unlike the URN form.
      bbox: `${west},${south},${east},${north},EPSG:4326`,
      count: String(SGW_IDENTIFY_COUNT),
      outputFormat: "application/json",
    }).toString()
  );
};

/** One feature's shape in lon/lat, fetched only once it is selected. */
export const sgwGeometryUrl = (
  root: string,
  layer: SgwLayerRef,
  geometryProperty: string,
  featureId: string,
): string =>
  `${workspaceUrl(root, layer)}?` +
  new URLSearchParams({
    service: "WFS",
    version: "2.0.0",
    request: "GetFeature",
    typeNames: layer.objectName,
    resourceId: featureId,
    propertyName: geometryProperty,
    srsName: "EPSG:4326",
    outputFormat: "application/json",
  }).toString();

/** One feature as SGW's GeoJSON gives it. */
export interface SgwFeature {
  id: string | null;
  properties: Record<string, unknown>;
  geometry: Geometry | null;
}

/** What a WFS read came to: features, a lapsed session, or a failure. */
export type SgwFeaturesAnswer =
  { status: "ok"; features: SgwFeature[] } | { status: "expired" | "error" };

/** Read a GeoJSON FeatureCollection, or null when it is not one. */
export const parseSgwFeatures = (text: string): SgwFeature[] | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const features = (parsed as { features?: unknown })?.features;
  if (!Array.isArray(features)) return null;
  return features.map((feature: Record<string, unknown>) => ({
    id: typeof feature?.id === "string" ? feature.id : null,
    properties:
      feature?.properties && typeof feature.properties === "object"
        ? (feature.properties as Record<string, unknown>)
        : {},
    geometry: (feature?.geometry as Geometry | null | undefined) ?? null,
  }));
};

/** Fetch and classify a WFS read; a lapsed session reads as such, never as empty. */
export const fetchSgwFeatures = async (
  url: string,
  signal?: AbortSignal,
): Promise<SgwFeaturesAnswer> => {
  const response = await sgwFetch(url, signal);
  if (isLogin(response)) return { status: "expired" };
  if (response.status === 200 && response.contentType.includes("json")) {
    const features = parseSgwFeatures(response.text);
    if (features) return { status: "ok", features };
  }
  return { status: "error" };
};

const eachPosition = (geometry: Geometry, visit: (p: Position) => void) => {
  switch (geometry.type) {
    case "Point":
      visit(geometry.coordinates);
      break;
    case "MultiPoint":
    case "LineString":
      geometry.coordinates.forEach(visit);
      break;
    case "MultiLineString":
    case "Polygon":
      geometry.coordinates.forEach((line) => line.forEach(visit));
      break;
    case "MultiPolygon":
      geometry.coordinates.forEach((polygon) =>
        polygon.forEach((ring) => ring.forEach(visit)),
      );
      break;
    case "GeometryCollection":
      geometry.geometries.forEach((part) => eachPosition(part, visit));
      break;
  }
};

/** A shape's extent as [west, south, east, north], or null for an empty one. */
export const geometryBounds = (geometry: Geometry): MapExtent | null => {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  eachPosition(geometry, ([x, y]) => {
    west = Math.min(west, x);
    south = Math.min(south, y);
    east = Math.max(east, x);
    north = Math.max(north, y);
  });
  return west === Infinity ? null : [west, south, east, north];
};
