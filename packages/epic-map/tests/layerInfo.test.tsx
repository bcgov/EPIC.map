// @vitest-environment jsdom
//
// What an expanded layer lists under its slider (MAP-110).

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { CatalogueLayer } from "@/api/useCatalogueSearch";

vi.mock("@/components/Layers/LayersContext", () => ({
  useLayers: () => ({
    opacities: {},
    setOpacity: vi.fn(),
    lineWidths: {},
    setLineWidth: vi.fn(),
  }),
}));

vi.mock("@/api/useLocalLayerInfo", () => ({
  useLocalLayerInfo: () => ({ data: undefined }),
}));

const { default: LayerInfo } = await import("@/components/Layers/LayerInfo");

const layer = (overrides: Partial<CatalogueLayer> = {}) =>
  ({
    id: "applied-1",
    objectName: "WHSE_TEST.A_LAYER",
    name: "A layer",
    description: "A long description of the layer.",
    lastUpdated: "2026-10-05",
    metadataUrl: "https://catalogue.example/dataset/a-layer",
    ...overrides,
  }) as CatalogueLayer;

afterEach(cleanup);

describe("an expanded layer's details", () => {
  it("shows the slider, last updated and the metadata link, but no description", () => {
    render(<LayerInfo layer={layer()} />);

    expect(screen.getByRole("slider")).toBeTruthy();
    expect(screen.getByText("Last updated")).toBeTruthy();
    expect(screen.getByText("Oct 5, 2026")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "View full metadata" })
        .getAttribute("href"),
    ).toBe("https://catalogue.example/dataset/a-layer");
    expect(screen.queryByText("Description")).toBeNull();
    expect(screen.queryByText("A long description of the layer.")).toBeNull();
  });

  // An empty list would still hold its margin open above the link.
  it("leaves no empty details list when there is no date", () => {
    const { container } = render(
      <LayerInfo layer={layer({ lastUpdated: "" })} />,
    );

    expect(container.querySelector("dl")).toBeNull();
  });
});
