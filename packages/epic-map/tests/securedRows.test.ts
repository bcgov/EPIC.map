import { describe, expect, it, vi } from "vitest";
import type { SecuredFeaturesAnswer } from "@/api/useSecuredFeatures";
import { localRecords } from "@/components/MetaData/localRows";
import {
  securedRows,
  withSecuredGeometry,
} from "@/components/MetaData/securedRows";
import { PIP_OBJECT_NAME } from "@/utils/localLayers";
import { securedLayerByName, securedLayerId } from "@/utils/securedLayers";
import type { SgwFeature } from "@/utils/sgw";

const PIP = securedLayerByName(PIP_OBJECT_NAME)!;
const RAAD = securedLayerByName("WHSE_ARCHAEOLOGY.RAAD_TFM_SITE")!;

const pipLayer = {
  id: securedLayerId(PIP_OBJECT_NAME),
  name: "PIP",
  objectName: PIP_OBJECT_NAME,
};
const raadLayer = {
  id: securedLayerId(RAAD.objectName),
  name: "RAAD",
  objectName: RAAD.objectName,
};

const found = (features: SgwFeature[]): SecuredFeaturesAnswer => ({
  status: "found",
  features,
  retrying: false,
  retry: vi.fn(),
});

/** One PIP row as SGW returns it: an area and one of its contacts. */
const contact = (
  fid: string,
  area: string,
  organization: string | null,
  extra: Record<string, unknown> = {},
): SgwFeature => ({
  id: fid,
  geometry: null,
  properties: {
    CNSLTN_AREA_GUID: area,
    CNSLTN_AREA_NAME: `Area ${area}`,
    CNSLTN_AREA_MAPSOURCE: "Treaty",
    CONTACT_TYPE: "Primary",
    CONTACT_GUID: `${fid}-contact`,
    ORGANIZATION_TYPE: "TRIBALCOUNCIL",
    CONTACT_ORGANIZATION_NAME: organization,
    CONTACT_NAME: "A. Person",
    CONTACT_ADDRESS: "1 Main St",
    CONTACT_CITY: "Victoria",
    CONTACT_PROVINCE: "BC",
    CONTACT_POSTAL_CODE: "V8V 1A1",
    CONTACT_PHONE_NUMBER: "2505550100",
    ...extra,
  },
});

describe("securedRows for PIP", () => {
  const features = [
    contact("f1", "A", "Second Nation"),
    contact("f2", "A", "First Nation"),
    contact("f3", "A", null),
    contact("f4", "B", "Third Nation"),
  ];

  it("lists areas, not rows, with each area's nations sorted and nulls last", () => {
    const { row } = securedRows(
      pipLayer,
      PIP,
      PIP.properties ?? [],
      found(features),
    );

    expect(row.status).toBe("found");
    expect(row.features.map(({ key, name }) => [key, name])).toEqual([
      ["A", "Area A"],
      ["B", "Area B"],
    ]);
    expect(row.features[0].records.map(({ id }) => id)).toEqual([
      "f2-contact",
      "f1-contact",
      "f3-contact",
    ]);
  });

  it("shows the same six fields the hosted PIP does", () => {
    const { row } = securedRows(
      pipLayer,
      PIP,
      PIP.properties ?? [],
      found([features[1]]),
    );
    const hosted = localRecords(PIP_OBJECT_NAME, {
      mapSource: "Treaty",
      contactType: "Primary",
      contacts: [
        {
          contactGuid: "f2-contact",
          organizationType: "TRIBALCOUNCIL",
          organizationName: "First Nation",
          contactName: "A. Person",
          address: "1 Main St",
          city: "Victoria",
          province: "BC",
          postalCode: "V8V 1A1",
          phoneNumber: "2505550100",
        },
      ],
    });

    expect(row.features[0].records).toEqual(hosted);
  });

  it("keys each area's shape by its first row, and never by an openmaps id", () => {
    const { row, featureIds } = securedRows(
      pipLayer,
      PIP,
      PIP.properties ?? [],
      found(features),
    );

    expect(featureIds).toEqual({ A: "f1", B: "f4" });
    expect(row.features.every(({ id }) => id === null)).toBe(true);
  });
});

describe("securedRows for any other layer", () => {
  it("lists each feature with its columns labelled, in the order asked", () => {
    const { row, featureIds } = securedRows(
      raadLayer,
      RAAD,
      ["SITE_ID", "BORDEN_NUMBER"],
      found([
        {
          id: "RAAD.1",
          geometry: null,
          properties: { BORDEN_NUMBER: "DcRu-1", SITE_ID: 7 },
        },
      ]),
    );

    expect(row.features).toHaveLength(1);
    expect(row.features[0]).toMatchObject({
      key: "RAAD.1",
      name: "RAAD",
      id: null,
    });
    expect(row.features[0].records[0].attributes).toEqual([
      { label: "Site Id", value: 7 },
      { label: "Borden Number", value: "DcRu-1" },
    ]);
    expect(featureIds).toEqual({ "RAAD.1": "RAAD.1" });
  });
});

describe("securedRows' states", () => {
  it("is pending until SGW answers", () => {
    expect(securedRows(raadLayer, RAAD, [], undefined).row.status).toBe(
      "pending",
    );
  });

  it("is empty when nothing is there", () => {
    expect(securedRows(raadLayer, RAAD, [], found([])).row).toMatchObject({
      status: "empty",
      features: [],
    });
  });

  it("stands as one retryable entry when SGW failed", () => {
    const { row } = securedRows(raadLayer, RAAD, [], {
      status: "error",
      features: [],
      retrying: true,
      retry: vi.fn(),
    });

    expect(row.status).toBe("error");
    expect(row.retrying).toBe(true);
    expect(row.features[0].failed).toBe(true);
  });
});

describe("withSecuredGeometry", () => {
  it("puts the selected feature's shape and extent in, and nothing else", () => {
    const { row } = securedRows(
      pipLayer,
      PIP,
      PIP.properties ?? [],
      found([contact("f1", "A", "One"), contact("f4", "B", "Two")]),
    );
    const geometry = { type: "Point" as const, coordinates: [-123, 49] };

    const [patched] = withSecuredGeometry([row], {
      layerId: pipLayer.id,
      featureKey: "B",
      geometry,
      bounds: [-123, 49, -123, 49],
    });

    expect(patched.features[0].geometry).toBeNull();
    expect(patched.features[1]).toMatchObject({
      geometry,
      bounds: [-123, 49, -123, 49],
    });
  });
});
