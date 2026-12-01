/**
 * DataBC's SiteMinder-protected GeoServer gateway (SGW).
 *
 * Restricted warehouse layers are read from it in the browser with the user's
 * own SiteMinder session cookie. Requests to it carry no headers at all: the
 * gateway refuses CORS preflights, and a custom header would trigger one.
 */

import { wmsGetMapUrl } from "@/utils/config";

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
export const sgwWmsTileUrl = (root: string, layer: SgwLayerRef): string =>
  wmsGetMapUrl(workspaceUrl(root, layer), layer.objectName);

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

/** GET with the session cookie, no headers, and redirects left visible so a login reads as one. */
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

/** Work out what the session can do with a layer, and its schema when it can read it. */
export const probeSgwLayer = async (
  root: string,
  layer: SgwLayerRef,
  signal?: AbortSignal,
): Promise<SgwAccessResult> => {
  try {
    const first = classifySchemaResponse(
      await sgwFetch(sgwSchemaUrl(root, layer), signal),
      layer.exclude,
    );
    if (first) return first;
    const access = classifyTiebreakResponse(
      await sgwFetch(sgwTiebreakUrl(root, layer), signal),
    );
    return { access, schema: null };
  } catch (error) {
    if (signal?.aborted) throw error;
    // A refused CORS answer or a dropped connection: nothing says whether the layer is readable.
    return { access: "unreachable", schema: null };
  }
};
