// @vitest-environment jsdom
//
// Which secured rows the panel lists, and how often SGW is asked about them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

type ProbeOptions = { checkLapse?: boolean };
const probe =
  vi.fn<
    (
      root: string,
      layer: { objectName: string },
      options?: ProbeOptions,
    ) => Promise<SgwAccessResult>
  >();
vi.mock("@/utils/sgw", () => ({
  probeSgwLayer: (
    root: string,
    layer: { objectName: string },
    _signal: AbortSignal,
    options?: ProbeOptions,
  ) => probe(root, layer, options),
  sgwSchemaUrl: (root: string, layer: { objectName: string }) =>
    `${root}/schema/${layer.objectName}`,
}));
// Real timers, short windows: sign-in polls for real.
vi.mock("@/utils/config", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SGW_SIGN_IN_POLL_MS: 10,
  SGW_SIGN_IN_TIMEOUT_MS: 300,
}));

const { SecuredSessionProvider, shownFavourites, useSecuredSession } =
  await import("@/components/Layers/SecuredSessionContext");

const favourite = (id: string, objectName: string) =>
  ({ id, objectName, name: objectName }) as FavouriteLayer;

const starred = favourite("cat-1", "WHSE_X.STARRED");
const pip = favourite(securedLayerId(PIP_OBJECT_NAME), PIP_OBJECT_NAME);
const raad = favourite(securedLayerId(RAAD), RAAD);

function Probe() {
  const session = useSecuredSession();
  const { problem, signingIn, popupBlocked, reloadKey } = session;
  return (
    <>
      <output>{JSON.stringify(session.access)}</output>
      <p data-testid="state">
        {JSON.stringify({ problem, signingIn, popupBlocked, reloadKey })}
      </p>
      <button type="button" onClick={session.signIn}>
        sign in
      </button>
      <button type="button" onClick={session.recheck}>
        try again
      </button>
      <button type="button" onClick={() => session.setActive(pip.id, true)}>
        activate
      </button>
    </>
  );
}

/** Enough of a map to take the error listener and fire at it. */
const fakeMap = () => {
  const handlers = new Map<string, (event: unknown) => void>();
  return {
    on: (type: string, handler: (event: unknown) => void) =>
      handlers.set(type, handler),
    off: vi.fn(),
    fire: (type: string, event: unknown) => handlers.get(type)?.(event),
  };
};

const renderSession = (map: ReturnType<typeof fakeMap> | null = null) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SecuredSessionProvider map={map as never}>
        <Probe />
      </SecuredSessionProvider>
    </QueryClientProvider>,
  );

const stateShown = () =>
  JSON.parse(screen.getByTestId("state").textContent ?? "{}");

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
  vi.restoreAllMocks();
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

describe("after the first check", () => {
  const PIP_SOURCE = `epic-wms-src-${securedLayerId(PIP_OBJECT_NAME)}`;

  it("asks again about a secured layer whose tiles fail, once a window", async () => {
    const map = fakeMap();
    renderSession(map);
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    vi.spyOn(console, "error").mockImplementation(() => {});

    map.fire("error", { error: new Error("tile"), sourceId: PIP_SOURCE });
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(3));
    expect(probe.mock.calls[2][1].objectName).toBe(PIP_OBJECT_NAME);

    // Once that recheck has settled, so react-query has nothing in flight to fold a second into.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    map.fire("error", { error: new Error("tile"), sourceId: PIP_SOURCE });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("leaves other sources alone, but still logs them", async () => {
    const map = fakeMap();
    renderSession(map);
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("basemap");

    map.fire("error", { error, sourceId: "basemap" });

    expect(logged).toHaveBeenCalledWith(error);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("refetches drawn tiles once a recheck has its answer", async () => {
    state.favourites = [pip];
    renderSession();
    await waitFor(() => expect(accessShown()).toEqual({ [pip.id]: "ok" }));
    const answers: (() => void)[] = [];
    probe.mockImplementation(
      () =>
        new Promise((resolve) =>
          answers.push(() =>
            resolve({
              access: "ok",
              schema: { geometryProperty: "SHAPE", properties: [] },
            }),
          ),
        ),
    );

    await userEvent.click(screen.getByRole("button", { name: "try again" }));
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(stateShown().reloadKey).toBe(0);

    act(() => answers[0]());

    await waitFor(() => expect(stateShown().reloadKey).toBe(1));
  });

  it("names an expired layer as the problem only once it is on the map", async () => {
    state.favourites = [pip];
    probe.mockResolvedValue({ access: "expired", schema: null });
    renderSession();
    await waitFor(() => expect(accessShown()).toEqual({ [pip.id]: "expired" }));

    expect(stateShown().problem).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "activate" }));

    expect(stateShown().problem).toBe("expired");
  });
});

describe("signing in again", () => {
  const popup = { close: vi.fn() };
  const sessionBack = { value: false };

  beforeEach(() => {
    state.favourites = [pip];
    sessionBack.value = false;
    popup.close.mockClear();
    probe.mockImplementation(() =>
      Promise.resolve(
        sessionBack.value
          ? {
              access: "ok",
              schema: { geometryProperty: "SHAPE", properties: [] },
            }
          : { access: "expired", schema: null },
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens the login in a window, then closes it once the session is back", async () => {
    const open = vi.fn(() => popup);
    vi.stubGlobal("open", open);
    renderSession();
    await waitFor(() => expect(accessShown()).toEqual({ [pip.id]: "expired" }));

    await userEvent.click(screen.getByRole("button", { name: "sign in" }));

    expect(open).toHaveBeenCalledWith(
      `${ROOT}/schema/${PIP_OBJECT_NAME}`,
      "epic-map-sgw-sign-in",
      expect.stringContaining("popup"),
    );
    expect(stateShown().signingIn).toBe(true);

    sessionBack.value = true;

    await waitFor(() => expect(popup.close).toHaveBeenCalled());
    await waitFor(() => expect(accessShown()).toEqual({ [pip.id]: "ok" }));
    await waitFor(() =>
      expect(stateShown()).toMatchObject({ signingIn: false, reloadKey: 1 }),
    );
    // The poll waits for ok, so it never asks the gateway the extra question.
    expect(probe).toHaveBeenCalledWith(
      ROOT,
      expect.objectContaining({ objectName: PIP_OBJECT_NAME }),
      { checkLapse: false },
    );
  });

  it("reopens the same window and waits afresh when asked again mid-wait", async () => {
    const open = vi.fn(() => popup);
    vi.stubGlobal("open", open);
    renderSession();
    await waitFor(() => expect(accessShown()).toEqual({ [pip.id]: "expired" }));

    await userEvent.click(screen.getByRole("button", { name: "sign in" }));
    await userEvent.click(screen.getByRole("button", { name: "sign in" }));

    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      "epic-map-sgw-sign-in",
      "epic-map-sgw-sign-in",
    ]);
    expect(stateShown().signingIn).toBe(true);

    sessionBack.value = true;

    await waitFor(() => expect(popup.close).toHaveBeenCalled());
    await waitFor(() =>
      expect(stateShown()).toMatchObject({ signingIn: false, reloadKey: 1 }),
    );
  });

  it("gives a second attempt its own deadline", async () => {
    vi.stubGlobal(
      "open",
      vi.fn(() => popup),
    );
    renderSession();
    await waitFor(() => expect(accessShown()).toEqual({ [pip.id]: "expired" }));

    // The mocked deadline is 300ms: the second click lands before the first one's runs out.
    await userEvent.click(screen.getByRole("button", { name: "sign in" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    await userEvent.click(screen.getByRole("button", { name: "sign in" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));

    expect(stateShown().signingIn).toBe(true);
  });

  it("says so when the browser blocks the window", async () => {
    vi.stubGlobal(
      "open",
      vi.fn(() => null),
    );
    renderSession();
    await waitFor(() => expect(accessShown()).toEqual({ [pip.id]: "expired" }));

    await userEvent.click(screen.getByRole("button", { name: "sign in" }));

    expect(stateShown()).toMatchObject({
      popupBlocked: true,
      signingIn: false,
    });
  });

  it("stops waiting at the deadline", async () => {
    vi.stubGlobal(
      "open",
      vi.fn(() => popup),
    );
    renderSession();
    await waitFor(() => expect(accessShown()).toEqual({ [pip.id]: "expired" }));

    await userEvent.click(screen.getByRole("button", { name: "sign in" }));

    await waitFor(() => expect(stateShown().signingIn).toBe(false), {
      timeout: 2000,
    });
    expect(popup.close).not.toHaveBeenCalled();
    expect(stateShown().reloadKey).toBe(0);
  });
});
