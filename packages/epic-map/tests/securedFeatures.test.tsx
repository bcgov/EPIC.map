// @vitest-environment jsdom
//
// A secured identify never goes out without its column list, and a failed one asks the session to look.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PIP_OBJECT_NAME } from "@/utils/localLayers";
import { securedLayerByName, securedLayerId } from "@/utils/securedLayers";

vi.mock("@/widget/MapWidgetContext", () => ({
  useMapWidget: () => ({
    secureGeoServerUrl: "https://test.apps.gov.bc.ca/ext/sgw",
  }),
}));

const recheckLayer = vi.fn();
vi.mock(
  "@/components/Layers/SecuredSessionContext",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    useSecuredSession: () => ({ recheckLayer }),
  }),
);

const { useSecuredFeatures } = await import("@/api/useSecuredFeatures");

const PIP = securedLayerByName(PIP_OBJECT_NAME)!;
const PIP_ID = securedLayerId(PIP_OBJECT_NAME);
const BOX = [-123.2, 49.2, -123.0, 49.3] as const;

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    {children}
  </QueryClientProvider>
);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  recheckLayer.mockClear();
});

describe("useSecuredFeatures", () => {
  it("fails a layer whose whitelist matched no column, without asking SGW", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    // What identifyProperties gives when SGW's columns no longer match the whitelist.
    const layers = [{ layerId: PIP_ID, spec: PIP, properties: [] }];

    const { result } = renderHook(() => useSecuredFeatures(layers, [...BOX]), {
      wrapper,
    });

    await waitFor(() => expect(result.current[PIP_ID].status).toBe("error"));
    expect(fetch).not.toHaveBeenCalled();
    expect(recheckLayer).not.toHaveBeenCalled();
  });

  it("asks the session to look when SGW's answer cannot be read", async () => {
    // What a lapsed session's login redirect looks like to a CORS fetch.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("cors"))),
    );
    const layers = [
      { layerId: PIP_ID, spec: PIP, properties: ["CNSLTN_AREA_NAME"] },
    ];

    const { result } = renderHook(() => useSecuredFeatures(layers, [...BOX]), {
      wrapper,
    });

    await waitFor(() => expect(result.current[PIP_ID].status).toBe("error"));
    expect(recheckLayer).toHaveBeenCalledWith(PIP_ID);
  });
});
