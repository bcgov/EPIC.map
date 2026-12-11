// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useAppliedLayers, type AppliedLayer } from "@/api/useAppliedLayers";
import { OPACITY_SAVE_DEBOUNCE_MS } from "@/utils/config";

const patch = vi.fn();
vi.mock("@/widget/MapWidgetContext", () => ({
  useMapWidget: () => ({ api: { patch } }),
}));

const LAYER_ID = "cat-0c1c0e2d-6a5e-4d9d-9c3f-1e2b3c4d5e6f";
const KEY = ["epic-map", "users", "me", "layers"];

const applied = (appliedId: number): AppliedLayer => ({
  id: LAYER_ID,
  packageId: "0c1c0e2d-6a5e-4d9d-9c3f-1e2b3c4d5e6f",
  objectName: "WHSE_ADMIN_BOUNDARIES.CLAB_INDIAN_RESERVES",
  name: "Indian Reserves",
  lastUpdated: "",
  description: null,
  metadataUrl: "",
  appliedId,
  opacity: 100,
});

const render = (appliedId: number) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(KEY, [applied(appliedId)]);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useAppliedLayers(), { wrapper });
  const opacity = () =>
    queryClient.getQueryData<AppliedLayer[]>(KEY)?.[0].opacity;
  return { result, queryClient, opacity };
};

describe("a failed opacity save", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    patch.mockReset().mockRejectedValue(new Error("refused"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("restores the opacity from before the drag", async () => {
    const { result, opacity } = render(7);

    act(() => {
      result.current.saveOpacity(LAYER_ID, 90);
      result.current.saveOpacity(LAYER_ID, 80);
    });
    await act(() => vi.advanceTimersByTimeAsync(OPACITY_SAVE_DEBOUNCE_MS));

    expect(patch).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(opacity()).toBe(100));
  });

  it("restores it after waiting for the layer to be saved", async () => {
    const { result, queryClient, opacity } = render(-1);

    act(() => result.current.saveOpacity(LAYER_ID, 80));
    await act(() => vi.advanceTimersByTimeAsync(OPACITY_SAVE_DEBOUNCE_MS));
    expect(patch).not.toHaveBeenCalled();

    act(() => {
      queryClient.setQueryData(KEY, [{ ...applied(7), opacity: 80 }]);
    });
    await act(() => vi.advanceTimersByTimeAsync(OPACITY_SAVE_DEBOUNCE_MS));

    expect(patch).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(opacity()).toBe(100));
  });
});
