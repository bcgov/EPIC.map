import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifySchemaResponse,
  classifyTiebreakResponse,
  normaliseSgwRoot,
  parseSgwSchema,
  fetchSgwFeatures,
  geometryBounds,
  identifyProperties,
  probeSgwLayer,
  sgwGeometryUrl,
  sgwIdentifyUrl,
  sgwWmsTileUrl,
  type SgwResponse,
} from "@/utils/sgw";

describe("normaliseSgwRoot", () => {
  it("strips trailing slashes", () => {
    expect(normaliseSgwRoot("https://apps.gov.bc.ca/ext/sgw/")).toBe(
      "https://apps.gov.bc.ca/ext/sgw",
    );
  });

  it("keeps a root as given", () => {
    expect(normaliseSgwRoot(" https://test.apps.gov.bc.ca/ext/sgw ")).toBe(
      "https://test.apps.gov.bc.ca/ext/sgw",
    );
  });

  it.each([
    undefined,
    null,
    "",
    "not a url",
    "http://apps.gov.bc.ca/ext/sgw",
    "https://apps.gov.bc.ca/ext/sgw?x=1",
    "https://apps.gov.bc.ca/ext/sgw#x",
    "https://user:pass@apps.gov.bc.ca/ext/sgw",
    "javascript:alert(1)",
  ])("refuses %s", (value) => {
    expect(normaliseSgwRoot(value)).toBeNull();
  });
});

describe("SGW access checks", () => {
  const ROOT = "https://test.apps.gov.bc.ca/ext/sgw";
  const PIP = {
    objectName: "WHSE_ADMIN_BOUNDARIES.PIP_CONSULTATION_AREAS_SP",
    workspace: "geo.allgov",
    exclude: ["PRIVATE_CONTACT_COMMENT"],
  };

  // GeoServer's JSON DescribeFeatureType, trimmed to what is read.
  const SCHEMA = JSON.stringify({
    featureTypes: [
      {
        typeName: PIP.objectName,
        properties: [
          { name: "CNSLTN_AREA_GUID", type: "xsd:string" },
          { name: "CNSLTN_AREA_NAME", type: "xsd:string" },
          { name: "PRIVATE_CONTACT_COMMENT", type: "xsd:string" },
          { name: "SHAPE", type: "gml:MultiPolygon" },
        ],
      },
    ],
  });

  const answer = (overrides: Partial<SgwResponse> = {}): SgwResponse => ({
    type: "cors",
    status: 200,
    contentType: "application/json;charset=UTF-8",
    text: SCHEMA,
    ...overrides,
  });

  const HIDDEN_500 = answer({
    status: 500,
    contentType: "text/html;charset=utf-8",
    text: "<html>HTTP Status 500 – Internal Server Error</html>",
  });
  const UNKNOWN = answer({
    contentType: "text/xml;charset=UTF-8",
    text: "<ServiceExceptionReport><ServiceException>Feature type :X unknown</ServiceException></ServiceExceptionReport>",
  });
  const LOGIN = answer({
    type: "opaqueredirect",
    status: 0,
    contentType: "",
    text: "",
  });

  const response = (r: SgwResponse) => ({
    type: r.type,
    status: r.status,
    headers: { get: () => r.contentType },
    text: () => Promise.resolve(r.text),
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("parseSgwSchema", () => {
    it("splits out the geometry and drops excluded columns", () => {
      expect(parseSgwSchema(SCHEMA, PIP.exclude)).toEqual({
        geometryProperty: "SHAPE",
        properties: ["CNSLTN_AREA_GUID", "CNSLTN_AREA_NAME"],
      });
    });

    it("refuses anything that is not a schema", () => {
      expect(parseSgwSchema("<html/>", [])).toBeNull();
      expect(parseSgwSchema("{}", [])).toBeNull();
    });
  });

  describe("classifySchemaResponse", () => {
    it("reads a JSON schema as readable", () => {
      expect(classifySchemaResponse(answer(), PIP.exclude)?.access).toBe("ok");
    });

    it("reads a redirect to the login page as an expired session", () => {
      expect(classifySchemaResponse(LOGIN, [])).toEqual({
        access: "expired",
        schema: null,
      });
    });

    it("reads a login page served in place as an expired session", () => {
      const inline = answer({ contentType: "text/html", text: "<form>" });
      expect(classifySchemaResponse(inline, [])?.access).toBe("expired");
    });

    it("reads a refusal as denied", () => {
      expect(classifySchemaResponse(answer({ status: 403 }), [])?.access).toBe(
        "denied",
      );
    });

    it("cannot tell from a 500 page, which is how a hidden layer answers", () => {
      expect(classifySchemaResponse(HIDDEN_500, [])).toBeNull();
    });
  });

  describe("classifyTiebreakResponse", () => {
    it("reads an unknown layer as one the user may not read", () => {
      expect(classifyTiebreakResponse(UNKNOWN)).toBe("denied");
    });

    it("reads a login as expired, and anything else as the gateway", () => {
      expect(classifyTiebreakResponse(LOGIN)).toBe("expired");
      expect(classifyTiebreakResponse(HIDDEN_500)).toBe("unreachable");
    });
  });

  describe("probeSgwLayer", () => {
    it("sends the cookie with no headers and sees redirects", async () => {
      const fetch = vi.fn(() => Promise.resolve(response(answer())));
      vi.stubGlobal("fetch", fetch);

      await probeSgwLayer(ROOT, PIP);

      const [url, init] = fetch.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(url.startsWith(`${ROOT}/geo.allgov?`)).toBe(true);
      expect(url).toContain("request=DescribeFeatureType");
      expect(init).toMatchObject({
        credentials: "include",
        redirect: "manual",
      });
      expect(init).not.toHaveProperty("headers");
    });

    it("asks once for a readable layer and returns its schema", async () => {
      const fetch = vi.fn(() => Promise.resolve(response(answer())));
      vi.stubGlobal("fetch", fetch);

      const result = await probeSgwLayer(ROOT, PIP);

      expect(result.access).toBe("ok");
      expect(result.schema?.geometryProperty).toBe("SHAPE");
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("tells a hidden layer by its tiebreak", async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(response(HIDDEN_500))
        .mockResolvedValueOnce(response(UNKNOWN));
      vi.stubGlobal("fetch", fetch);

      expect(await probeSgwLayer(ROOT, PIP)).toEqual({
        access: "denied",
        schema: null,
      });
      expect(fetch.mock.calls[1][0]).toContain("request=GetFeature");
    });

    it("reads an answer CORS blocked as a lapsed session", async () => {
      // SiteMinder's login redirect: no CORS headers, but the gateway answered.
      const fetch = vi.fn((_url: string, init: RequestInit) =>
        init.mode === "no-cors"
          ? Promise.resolve(response(answer({ type: "opaque", status: 0 })))
          : Promise.reject(new TypeError("cors")),
      );
      vi.stubGlobal("fetch", fetch);

      expect((await probeSgwLayer(ROOT, PIP)).access).toBe("expired");
      const [url, init] = fetch.mock.calls[1];
      expect(url).toContain("request=DescribeFeatureType");
      expect(init).toMatchObject({ mode: "no-cors", credentials: "include" });
      expect(init).not.toHaveProperty("headers");
    });

    it("reads no answer at all as unreachable", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.reject(new TypeError("offline"))),
      );

      expect((await probeSgwLayer(ROOT, PIP)).access).toBe("unreachable");
    });

    it("passes on an abort during the lapse check, rather than reading it as unreachable", async () => {
      const controller = new AbortController();
      const blocked = new TypeError("cors");
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init: RequestInit) => {
          if (init.mode !== "no-cors") return Promise.reject(blocked);
          controller.abort();
          return Promise.reject(new Error("aborted"));
        }),
      );

      await expect(probeSgwLayer(ROOT, PIP, controller.signal)).rejects.toBe(
        blocked,
      );
    });

    it("asks once when told not to check for a lapse", async () => {
      const fetch = vi.fn(() => Promise.reject(new TypeError("cors")));
      vi.stubGlobal("fetch", fetch);

      const result = await probeSgwLayer(ROOT, PIP, undefined, {
        checkLapse: false,
      });

      expect(result.access).toBe("unreachable");
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });
});

describe("sgwWmsTileUrl", () => {
  const url = sgwWmsTileUrl("https://apps.gov.bc.ca/ext/sgw", {
    objectName: "WHSE_ADMIN_BOUNDARIES.PIP_CONSULTATION_AREAS_SP",
    workspace: "geo.allgov",
    exclude: [],
  });

  it("asks the layer's workspace for it by its bare name", () => {
    expect(
      url.startsWith("https://apps.gov.bc.ca/ext/sgw/geo.allgov?SERVICE=WMS"),
    ).toBe(true);
    expect(url).toContain(
      "&LAYERS=WHSE_ADMIN_BOUNDARIES.PIP_CONSULTATION_AREAS_SP&",
    );
    expect(url).not.toContain("pub:");
  });

  it("leaves MapLibre's bbox placeholder for it to fill", () => {
    expect(url).toContain("&BBOX={bbox-epsg-3857}");
  });

  it("asks for the layer's own style by name, and none when it has none", () => {
    const layer = {
      objectName: "WHSE_ADMIN_BOUNDARIES.PIP_CONSULTATION_AREAS_SP",
      workspace: "geo.allgov",
      exclude: [],
    };

    expect(
      sgwWmsTileUrl("https://apps.gov.bc.ca/ext/sgw", {
        ...layer,
        style: "line",
      }),
    ).toContain("&STYLES=line");
    expect(
      sgwWmsTileUrl("https://apps.gov.bc.ca/ext/sgw", {
        ...layer,
        style: null,
      }),
    ).not.toContain("STYLES");
    expect(url).not.toContain("STYLES");
  });
});

describe("SGW identify", () => {
  const ROOT = "https://test.apps.gov.bc.ca/ext/sgw";
  const LAYER = {
    objectName: "WHSE_ADMIN_BOUNDARIES.PIP_CONSULTATION_AREAS_SP",
    workspace: "geo.allgov",
    exclude: ["PRIVATE_CONTACT_COMMENT"],
  };
  const params = (url: string) => new URL(url).searchParams;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks for the columns only, in lon/lat, inside the click's box", () => {
    const url = sgwIdentifyUrl(
      ROOT,
      LAYER,
      ["CNSLTN_AREA_GUID", "CONTACT_NAME"],
      [-123.2, 49.2, -123.0, 49.3],
    );

    expect(url.startsWith(`${ROOT}/geo.allgov?`)).toBe(true);
    expect(params(url).get("request")).toBe("GetFeature");
    expect(params(url).get("propertyName")).toBe(
      "CNSLTN_AREA_GUID,CONTACT_NAME",
    );
    expect(params(url).get("bbox")).toBe("-123.2,49.2,-123,49.3,EPSG:4326");
    expect(params(url).get("srsName")).toBe("EPSG:4326");
    expect(params(url).get("count")).toBe("100");
  });

  it("refuses to ask without columns, which would fetch them all", () => {
    expect(() =>
      sgwIdentifyUrl(ROOT, LAYER, [], [-123.2, 49.2, -123.0, 49.3]),
    ).toThrow(/No readable columns/);
  });

  it("asks for one feature's shape by its id", () => {
    const url = sgwGeometryUrl(ROOT, LAYER, "SHAPE", "PIP.f1");

    expect(params(url).get("resourceId")).toBe("PIP.f1");
    expect(params(url).get("propertyName")).toBe("SHAPE");
  });

  it("keeps a layer's whitelist to the columns the schema has", () => {
    const schema = { geometryProperty: "SHAPE", properties: ["A", "B", "C"] };

    expect(identifyProperties(schema, ["C", "A", "GONE"])).toEqual(["C", "A"]);
    expect(identifyProperties(schema, null)).toEqual(["A", "B", "C"]);
  });

  it("reads features, a lapsed session, and anything else", async () => {
    const reply = (r: Partial<SgwResponse>) =>
      Promise.resolve({
        type: r.type ?? "cors",
        status: r.status ?? 200,
        headers: { get: () => r.contentType ?? "application/json" },
        text: () => Promise.resolve(r.text ?? ""),
      });
    const fetch = vi
      .fn()
      .mockReturnValueOnce(
        reply({
          text: JSON.stringify({
            features: [{ id: "F.1", properties: { A: 1 }, geometry: null }],
          }),
        }),
      )
      .mockReturnValueOnce(reply({ type: "opaqueredirect", status: 0 }))
      .mockReturnValueOnce(reply({ status: 500, contentType: "text/html" }));
    vi.stubGlobal("fetch", fetch);

    expect(await fetchSgwFeatures("u")).toEqual({
      status: "ok",
      features: [{ id: "F.1", properties: { A: 1 }, geometry: null }],
    });
    expect(await fetchSgwFeatures("u")).toEqual({ status: "expired" });
    expect(await fetchSgwFeatures("u")).toEqual({ status: "error" });
  });
});

describe("geometryBounds", () => {
  it("spans every ring of a multipolygon", () => {
    expect(
      geometryBounds({
        type: "MultiPolygon",
        coordinates: [
          [
            [
              [-125, 49],
              [-124, 49],
              [-124, 50],
              [-125, 49],
            ],
          ],
          [
            [
              [-121, 51],
              [-120, 51],
              [-120, 52],
              [-121, 51],
            ],
          ],
        ],
      }),
    ).toEqual([-125, 49, -120, 52]);
  });

  it("is null for an empty shape", () => {
    expect(geometryBounds({ type: "MultiPoint", coordinates: [] })).toBeNull();
  });
});
