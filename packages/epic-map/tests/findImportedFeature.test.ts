import { QueryClient } from "@tanstack/react-query";
import type { FeatureCollection } from "geojson";
import { describe, expect, it } from "vitest";
import {
  findImportedFeature,
  importedFeaturesKey,
} from "@/api/useImportedLayers";

const LAYER = "0b8f6a57-3c0e-4c55-9d38-8e5a4c1c2f10";
const POINT = { type: "Point" as const, coordinates: [-123, 49] };

const cached = () => {
  const queryClient = new QueryClient();
  const features: FeatureCollection = {
    type: "FeatureCollection",
    features: [
      { type: "Feature", id: 3, geometry: POINT, properties: { name: "A" } },
      { type: "Feature", id: 4, geometry: POINT, properties: { name: "B" } },
    ],
  };
  queryClient.setQueryData(importedFeaturesKey(LAYER), features);
  return queryClient;
};

describe("findImportedFeature", () => {
  it("finds a feature by the numeric id the map reports", () => {
    expect(findImportedFeature(cached(), LAYER, 4)?.properties?.name).toBe("B");
  });

  it("finds it by the string id What's here sends", () => {
    expect(findImportedFeature(cached(), LAYER, "4")?.properties?.name).toBe(
      "B",
    );
  });

  it("finds nothing without an id or before the features are fetched", () => {
    expect(findImportedFeature(cached(), LAYER, undefined)).toBeNull();
    expect(findImportedFeature(new QueryClient(), LAYER, 4)).toBeNull();
  });
});
