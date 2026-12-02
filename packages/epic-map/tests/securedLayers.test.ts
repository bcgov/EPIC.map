import { describe, expect, it } from "vitest";
import { PIP_OBJECT_NAME, localLayerId } from "@/utils/localLayers";
import {
  SECURED_LAYERS,
  isSecuredLayerId,
  layerRecordNoun,
  securedLayer,
  securedLayerByName,
  securedLayerId,
} from "@/utils/securedLayers";

describe("the secured layer registry", () => {
  it("mirrors the layers map-api seeds", () => {
    // Keep in step with SECURED_LAYERS in map-api's registry_service.
    expect(SECURED_LAYERS.map(({ objectName }) => objectName)).toEqual([
      PIP_OBJECT_NAME,
      "WHSE_HUMAN_CULTURAL_ECONOMIC.FN_TERRITORIAL_WS_ZONES_SP",
      "WHSE_ARCHAEOLOGY.RAAD_TFM_SITE",
    ]);
  });

  it("draws PIP with GeoServer's outline, since its default style is one Nation's", () => {
    expect(securedLayerByName(PIP_OBJECT_NAME)?.style).toBe("line");
  });

  it("never fetches PIP's private contact comment", () => {
    expect(securedLayerByName(PIP_OBJECT_NAME)?.exclude).toContain(
      "PRIVATE_CONTACT_COMMENT",
    );
  });

  it("finds a layer by its panel id, not by its object name", () => {
    expect(securedLayer(securedLayerId(PIP_OBJECT_NAME))?.objectName).toBe(
      PIP_OBJECT_NAME,
    );
    expect(securedLayer(localLayerId(PIP_OBJECT_NAME))).toBeUndefined();
    expect(securedLayer(PIP_OBJECT_NAME)).toBeUndefined();
  });

  it("tells a secured id from any other", () => {
    expect(isSecuredLayerId(securedLayerId(PIP_OBJECT_NAME))).toBe(true);
    expect(isSecuredLayerId(localLayerId(PIP_OBJECT_NAME))).toBe(false);
    expect(isSecuredLayerId("cat-0c1c0e2d")).toBe(false);
    expect(isSecuredLayerId(null)).toBe(false);
  });
});

describe("layerRecordNoun", () => {
  it("reads the secured registry first", () => {
    const raad = "WHSE_ARCHAEOLOGY.RAAD_TFM_SITE";
    expect(
      layerRecordNoun({ id: securedLayerId(raad), objectName: raad }),
    ).toBe("Record");
    expect(
      layerRecordNoun({
        id: securedLayerId(PIP_OBJECT_NAME),
        objectName: PIP_OBJECT_NAME,
      }),
    ).toBe("Nation");
  });

  it("falls back to the hosted registry, then the default", () => {
    expect(
      layerRecordNoun({
        id: localLayerId(PIP_OBJECT_NAME),
        objectName: PIP_OBJECT_NAME,
      }),
    ).toBe("Nation");
    expect(layerRecordNoun({ id: "cat-x", objectName: "WHSE_X.Y" })).toBe(
      "Record",
    );
  });
});
