// @vitest-environment jsdom
//
// The hint under a secured row SGW could not vouch for, and what it offers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CatalogueLayer } from "@/api/useCatalogueSearch";
import { PIP_OBJECT_NAME, localLayerId } from "@/utils/localLayers";
import { securedLayerId } from "@/utils/securedLayers";

const signIn = vi.fn();
const recheck = vi.fn();
const session = {
  access: {} as Record<string, string>,
  signingIn: false,
};

vi.mock("@/components/Layers/LayersContext", () => ({
  useLayers: () => ({
    visibleIds: new Set(),
    favourites: [],
    favouritePendingIds: new Set(),
    expandedId: null,
    pendingIds: new Set(),
    focusPendingIds: new Set(),
    focusErrors: {},
    focusLayer: vi.fn(),
    belowFloorIds: new Set(),
    layerFloors: {},
    beyondReachIds: new Set(),
    atVisibleLimit: false,
    toggleVisible: vi.fn(),
    toggleFavourite: vi.fn(),
    toggleExpanded: vi.fn(),
    // The collapsed info panel under the row reads these.
    opacities: {},
    lineWidths: {},
    setOpacity: vi.fn(),
    setLineWidth: vi.fn(),
  }),
}));
vi.mock("@/api/useLocalLayerInfo", () => ({
  useLocalLayerInfo: () => ({ data: undefined }),
}));
vi.mock("@/components/Layers/SecuredSessionContext", () => ({
  useSecuredSession: () => ({ ...session, signIn, recheck }),
}));

const { default: LayerRow } = await import("@/components/Layers/LayerRow");

const sgwPip = {
  id: securedLayerId(PIP_OBJECT_NAME),
  objectName: PIP_OBJECT_NAME,
  name: "PIP",
} as CatalogueLayer;

beforeEach(() => {
  session.access = {};
  session.signingIn = false;
  signIn.mockClear();
  recheck.mockClear();
});
afterEach(cleanup);

describe("a secured row's hint", () => {
  it("offers to sign in again when the session has ended", async () => {
    session.access = { [sgwPip.id]: "expired" };
    render(<LayerRow layer={sgwPip} restricted />);

    await userEvent.click(
      screen.getByRole("button", { name: "Sign in again to show PIP" }),
    );

    expect(signIn).toHaveBeenCalled();
  });

  it("offers a retry when SGW could not be reached", async () => {
    session.access = { [sgwPip.id]: "unreachable" };
    render(<LayerRow layer={sgwPip} restricted />);

    await userEvent.click(
      screen.getByRole("button", { name: "Try PIP again" }),
    );

    expect(recheck).toHaveBeenCalled();
  });

  it("stays pressable while a sign-in window is open, to reopen it", async () => {
    session.access = { [sgwPip.id]: "expired" };
    session.signingIn = true;
    render(<LayerRow layer={sgwPip} restricted />);

    await userEvent.click(
      screen.getByRole("button", { name: "Sign in again to show PIP" }),
    );

    expect(signIn).toHaveBeenCalled();
  });

  it("says nothing for a readable layer, or a hosted one of the same name", () => {
    session.access = { [sgwPip.id]: "ok" };
    render(
      <>
        <LayerRow layer={sgwPip} restricted />
        <LayerRow
          layer={{ ...sgwPip, id: localLayerId(PIP_OBJECT_NAME) }}
          restricted
        />
      </>,
    );

    expect(screen.queryByRole("button", { name: /Sign in again/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /again$/ })).toBeNull();
  });
});
