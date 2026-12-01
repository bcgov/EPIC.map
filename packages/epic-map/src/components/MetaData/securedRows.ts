import type {
  SecuredFeaturesAnswer,
  SecuredGeometry,
} from "@/api/useSecuredFeatures";
import { pipAttributes } from "@/components/MetaData/localRows";
import {
  errorFeature,
  recordFromProperties,
  type MetaDataFeatureEntry,
  type MetaDataLayer,
  type MetaDataRecord,
  type MetaDataRow,
} from "@/components/MetaData/metaDataUtils";
import type { SecuredLayerSpec } from "@/utils/securedLayers";
import type { SgwFeature } from "@/utils/sgw";

/** One secured layer's row, and the SGW id each listed feature's shape is fetched by. */
export interface SecuredRows {
  row: MetaDataRow;
  /** Feature key to SGW feature id; an area's contacts share one shape, so its first row stands in. */
  featureIds: Readonly<Record<string, string>>;
}

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const string = String(value).trim();
  return string === "" ? null : string;
};

/** Nulls last, as the hosted ingest's ORDER BY puts them. */
const byText = (a: unknown, b: unknown): number => {
  const left = text(a);
  const right = text(b);
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left.localeCompare(right);
};

/** One nation's entry, mapped from BCGW's columns to the hosted record's keys. */
const pipRecord = (
  properties: Record<string, unknown>,
  index: number,
): MetaDataRecord => ({
  id: text(properties.CONTACT_GUID) ?? String(index),
  attributes: pipAttributes(
    {
      mapSource: properties.CNSLTN_AREA_MAPSOURCE,
      contactType: properties.CONTACT_TYPE,
    },
    {
      contactGuid: properties.CONTACT_GUID,
      organizationType: properties.ORGANIZATION_TYPE,
      organizationName: properties.CONTACT_ORGANIZATION_NAME,
      contactName: properties.CONTACT_NAME,
      address: properties.CONTACT_ADDRESS,
      city: properties.CONTACT_CITY,
      province: properties.CONTACT_PROVINCE,
      postalCode: properties.CONTACT_POSTAL_CODE,
      phoneNumber: properties.CONTACT_PHONE_NUMBER,
    },
  ),
});

/** PIP comes as one row per area per contact; the popup lists areas and pages their nations. */
const pipFeatures = (
  layer: MetaDataLayer,
  features: readonly SgwFeature[],
): { entries: MetaDataFeatureEntry[]; featureIds: Record<string, string> } => {
  const areas = new Map<string, SgwFeature[]>();
  for (const feature of features) {
    const key = text(feature.properties.CNSLTN_AREA_GUID);
    if (!key) continue;
    areas.set(key, [...(areas.get(key) ?? []), feature]);
  }

  const featureIds: Record<string, string> = {};
  const entries = [...areas].map(([key, contacts]) => {
    const first = contacts[0];
    if (first.id) featureIds[key] = first.id;
    const sorted = [...contacts].sort(
      (a, b) =>
        byText(
          a.properties.CONTACT_ORGANIZATION_NAME,
          b.properties.CONTACT_ORGANIZATION_NAME,
        ) || byText(a.properties.CONTACT_GUID, b.properties.CONTACT_GUID),
    );
    return {
      key,
      name: text(first.properties.CNSLTN_AREA_NAME) ?? layer.name,
      records: sorted.map((contact, index) =>
        pipRecord(contact.properties, index),
      ),
      id: null,
      geometry: null,
      bounds: null,
    };
  });
  return { entries, featureIds };
};

/** Any other secured layer: a feature per row, its columns in the order they were asked for. */
const plainFeatures = (
  layer: MetaDataLayer,
  spec: SecuredLayerSpec,
  properties: readonly string[],
  features: readonly SgwFeature[],
): { entries: MetaDataFeatureEntry[]; featureIds: Record<string, string> } => {
  const featureIds: Record<string, string> = {};
  const entries = features.map((feature, index) => {
    const key = feature.id ?? `${layer.id}-${index}`;
    if (feature.id) featureIds[key] = feature.id;
    const names =
      properties.length > 0 ? properties : Object.keys(feature.properties);
    return {
      key,
      name:
        (spec.nameProperty && text(feature.properties[spec.nameProperty])) ||
        layer.name,
      records: [
        recordFromProperties(
          names.map((name) => ({ name, value: feature.properties[name] })),
        ),
      ],
      id: null,
      geometry: null,
      bounds: null,
    };
  });
  return { entries, featureIds };
};

/**
 * The popup row for a secured layer.
 *
 * Every entry's `id` is null: a highlight by id would be drawn from openmaps,
 * which does not publish these layers. Its shape arrives as `geometry` instead.
 */
export const securedRows = (
  layer: MetaDataLayer,
  spec: SecuredLayerSpec,
  properties: readonly string[],
  answer: SecuredFeaturesAnswer | undefined,
): SecuredRows => {
  if (!answer || answer.status === "pending") {
    return {
      row: { layer, status: "pending", features: [], retrying: false },
      featureIds: {},
    };
  }
  if (answer.status === "error") {
    return {
      row: {
        layer,
        status: "error",
        features: [errorFeature(layer)],
        retrying: answer.retrying,
      },
      featureIds: {},
    };
  }

  const { entries, featureIds } =
    spec.grouping === "pip"
      ? pipFeatures(layer, answer.features)
      : plainFeatures(layer, spec, properties, answer.features);

  return {
    row: {
      layer,
      status: entries.length > 0 ? "found" : "empty",
      features: entries,
      retrying: false,
    },
    featureIds,
  };
};

/** The rows with the selected secured feature's shape put in, once it has arrived. */
export const withSecuredGeometry = (
  rows: readonly MetaDataRow[],
  geometry: SecuredGeometry | null,
): MetaDataRow[] =>
  rows.map((row) =>
    geometry && row.layer.id === geometry.layerId
      ? {
          ...row,
          features: row.features.map((entry) =>
            entry.key === geometry.featureKey
              ? {
                  ...entry,
                  geometry: geometry.geometry,
                  bounds: geometry.bounds,
                }
              : entry,
          ),
        }
      : row,
  );
