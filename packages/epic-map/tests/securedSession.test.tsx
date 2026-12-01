// @vitest-environment jsdom
//
// Which secured rows the panel lists, and how often SGW is asked about them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { FavouriteLayer } from "@/api/useFavouriteLayers";
import { PIP_OBJECT_NAME } from "@/utils/localLayers";
import { securedLayerId } from "@/utils/securedLayers";
import type { SgwAccessResult } from "@/utils/sgw";

const RAAD = "WHSE_ARCHAEOLOGY.RAAD_TFM_SITE";
const ROOT = "https://test.apps.gov.bc.ca/ext/sgw";

const state = {
  root: ROOT as string | null,
  favourites: [] as FavouriteLayer[],
};

vi.mock("@/widget/MapWidgetContext", () => ({
  useMapWidget: () => ({ secureGeoServerUrl: state.root }),
}));
vi.mock("@/api/useFavouriteLayers", () => ({
  useFavouriteLayers: () => ({ favourites: state.favourites }),
}));

const probe =
  vi.fn<
    (root: string, layer: { objectName: string }) => Promise<SgwAccessResult>
  >();
vi.mock("@/utils/sgw", () => ({
  probeSgwLayer: (root: string, layer: { objectName: string }) =>
    probe(root, layer),
}));

const { SecuredSessionProvider, shownFavourites, useSecuredSession } =
  await import("@/components/Layers/SecuredSessionContext");

const favourite = (id: string, objectName: string) =>
  ({ id, objectName, name: objectName }) as FavouriteLayer;

const starred = favourite("cat-1", "WHSE_X.STARRED");
const pip = favourite(securedLayerId(PIP_OBJECT_NAME), PIP_OBJECT_NAME);
const raad = favourite(securedLayerId(RAAD), RAAD);

function Probe() {
  const { access } = useSecuredSession();
  return <output>{JSON.stringify(access)}</output>;
}

const renderSession = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SecuredSessionProvider>
        <Probe />
      </SecuredSessionProvider>
    </QueryClientProvider>,
  );

const accessShown = () =>
  JSON.parse(screen.getByRole("status").textContent ?? "{}");

beforeEach(() => {
  state.root = ROOT;
  state.favourites = [starred, pip, raad];
  probe.mockImplementation((_root, layer) =>
    Promise.resolve(
      layer.objectName === RAAD
        ? { access: "denied", schema: null }
        : {
            access: "ok",
            schema: { geometryProperty: "SHAPE", properties: [] },
          },
    ),
  );
});

afterEach(() => {
  cleanup();
  probe.mockReset();
});

describe("shownFavourites", () => {
  const session = (access: Record<string, string>, available = true) => ({
    available,
    access: access as never,
  });

  it("lists a secured row SGW says the user may read", () => {
    expect(
      shownFavourites([starred, pip], session({ [pip.id]: "ok" })),
    ).toEqual([starred, pip]);
  });

  it("hides a denied row, and one still being checked", () => {
    const shown = shownFavourites(
      [starred, pip, raad],
      session({ [pip.id]: "checking", [raad.id]: "denied" }),
    );
    expect(shown).toEqual([starred]);
  });

  it("keeps a row whose answer was a login or an outage, for its hint", () => {
    const shown = shownFavourites(
      [pip, raad],
      session({ [pip.id]: "expired", [raad.id]: "unreachable" }),
    );
    expect(shown).toEqual([pip, raad]);
  });

  it("hides every secured row when the host gave no SGW root", () => {
    expect(
      shownFavourites([starred, pip], session({ [pip.id]: "ok" }, false)),
    ).toEqual([starred]);
  });

  it("returns the same list when nothing is secured", () => {
    const list = [starred];
    expect(shownFavourites(list, session({}))).toBe(list);
  });
});

describe("SecuredSessionProvider", () => {
  it("asks SGW once about each secured favourite", async () => {
    renderSession();

    await waitFor(() =>
      expect(accessShown()).toEqual({ [pip.id]: "ok", [raad.id]: "denied" }),
    );
    expect(probe).toHaveBeenCalledTimes(2);
    expect(probe.mock.calls.map(([root]) => root)).toEqual([ROOT, ROOT]);
  });

  it("reads as checking until SGW answers", () => {
    probe.mockImplementation(() => new Promise(() => {}));
    renderSession();

    expect(accessShown()).toEqual({
      [pip.id]: "checking",
      [raad.id]: "checking",
    });
  });

  it("asks nothing without a root", () => {
    state.root = null;
    renderSession();

    expect(accessShown()).toEqual({});
    expect(probe).not.toHaveBeenCalled();
  });

  it("asks nothing when the user was given no secured layer", () => {
    state.favourites = [starred];
    renderSession();

    expect(probe).not.toHaveBeenCalled();
  });
});
