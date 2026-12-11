import { describe, expect, it } from "vitest";
import {
  EAO_OBJECT_NAME,
  PIP_OBJECT_NAME,
  localLayerId,
  shownHostedLayers,
} from "@/utils/localLayers";

const PIP = localLayerId(PIP_OBJECT_NAME);
const EAO = localLayerId(EAO_OBJECT_NAME);

describe("shownHostedLayers", () => {
  it("names a switched-on layer as its favourite does", () => {
    const shown = shownHostedLayers([{ id: PIP, name: "PIP" }], new Set([PIP]));
    expect(shown.map(({ layerId, name }) => ({ layerId, name }))).toEqual([
      { layerId: PIP, name: "PIP" },
    ]);
  });

  it("keeps a switched-on layer whose favourite has no name", () => {
    expect(shownHostedLayers([], new Set([PIP]))[0].name).toBe(PIP_OBJECT_NAME);
  });

  it("leaves out layers that are off, and EAO's footprints", () => {
    expect(shownHostedLayers([], new Set())).toEqual([]);
    expect(shownHostedLayers([], new Set([EAO]))).toEqual([]);
  });
});
