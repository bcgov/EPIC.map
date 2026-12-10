/**
 * Restricted warehouse layers the browser draws from SGW, as the panel needs to know them.
 *
 * Mirrors SECURED_LAYERS in map-api's registry_service, which seeds the favourites.
 * Addressed by row id (`sgw-<name>`) rather than object name, because the
 * hidden hosted PIP shares its object name with the SGW one.
 */
import {
  PIP_DESCRIPTION,
  PIP_METADATA_URL,
  PIP_OBJECT_NAME,
  recordNoun as hostedRecordNoun,
} from "@/utils/localLayers";

export interface SecuredLayerSpec {
  objectName: string;
  /** SGW workspace the layer is published in, e.g. `geo.allgov`. */
  workspace: string;
  /** How identify presents rows: "pip" pages contacts per area, null lists each feature. */
  grouping: "pip" | null;
  /** Columns never requested, even from a user allowed to read them. */
  exclude: readonly string[];
  /** The only columns identify asks for, or null for every column the user may read. */
  properties: readonly string[] | null;
  /** The SGW style the map asks for by name, or null for the layer's default. */
  style: string | null;
  /** Column the popup names a feature by, or null to use the layer's name. */
  nameProperty: string | null;
  /** What one set of attributes is called in the pager. */
  recordNoun: string;
  /** Lowest zoom it is drawn at, or null for the widget default. */
  minZoom: number | null;
  /** The catalogue page, or null where there is none. */
  metadataUrl: string | null;
  /** What the dataset is, for the expanded layer info. */
  description: string | null;
}

/** The favourite source map-api seeds these under. */
export const SGW_SOURCE = "sgw";

export const SECURED_LAYERS: readonly SecuredLayerSpec[] = [
  {
    objectName: PIP_OBJECT_NAME,
    workspace: "geo.allgov",
    grouping: "pip",
    // Internal notes about a contact; never shown, so never fetched.
    exclude: ["PRIVATE_CONTACT_COMMENT"],
    // What the hosted PIP ingests (source_select.sql): the popup's six fields and their keys.
    properties: [
      "CNSLTN_AREA_GUID",
      "CNSLTN_AREA_NAME",
      "CNSLTN_AREA_MAPSOURCE",
      "CONTACT_TYPE",
      "CONTACT_GUID",
      "ORGANIZATION_TYPE",
      "CONTACT_ORGANIZATION_NAME",
      "CONTACT_NAME",
      "CONTACT_ADDRESS",
      "CONTACT_CITY",
      "CONTACT_PROVINCE",
      "CONTACT_POSTAL_CODE",
      "CONTACT_PHONE_NUMBER",
    ],
    nameProperty: "CNSLTN_AREA_NAME",
    // GeoServer's built-in outline: PIP's default style is one Nation's area of 303.
    style: "line",
    recordNoun: "Nation",
    minZoom: null,
    metadataUrl: PIP_METADATA_URL,
    description: PIP_DESCRIPTION,
  },
  {
    // Workspace unconfirmed: hidden from IDIRs without the grant, so only DataBC can say.
    objectName: "WHSE_HUMAN_CULTURAL_ECONOMIC.FN_TERRITORIAL_WS_ZONES_SP",
    workspace: "geo.allgov",
    grouping: null,
    exclude: [],
    properties: null,
    nameProperty: null,
    style: null,
    recordNoun: "Record",
    minZoom: null,
    metadataUrl: null,
    description: null,
  },
  {
    objectName: "WHSE_ARCHAEOLOGY.RAAD_TFM_SITE",
    workspace: "geo.allgov",
    grouping: null,
    exclude: [],
    properties: null,
    nameProperty: null,
    style: null,
    recordNoun: "Record",
    minZoom: null,
    metadataUrl: null,
    description: null,
  },
];

/** The panel's id for a secured layer, spelled as its favourite row is mapped. */
export const securedLayerId = (objectName: string): string =>
  `sgw-${objectName}`;

/** Whether this panel id names a secured layer. */
export const isSecuredLayerId = (layerId: string | null | undefined): boolean =>
  Boolean(layerId?.startsWith("sgw-"));

/** The secured layer this panel id names, or undefined for any other. */
export const securedLayer = (
  layerId: string | null | undefined,
): SecuredLayerSpec | undefined =>
  SECURED_LAYERS.find((spec) => securedLayerId(spec.objectName) === layerId);

/** The secured layer with this object name, or undefined. */
export const securedLayerByName = (
  objectName: string,
): SecuredLayerSpec | undefined =>
  SECURED_LAYERS.find((spec) => spec.objectName === objectName);

/** What to call one set of attributes on this layer, secured first, by id. */
export const layerRecordNoun = (layer: {
  id: string;
  objectName?: string | null;
}): string =>
  securedLayer(layer.id)?.recordNoun ?? hostedRecordNoun(layer.objectName);
