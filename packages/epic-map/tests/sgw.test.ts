import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifySchemaResponse,
  classifyTiebreakResponse,
  normaliseSgwRoot,
  parseSgwSchema,
  probeSgwLayer,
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

    it("reads a failed fetch as unreachable", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.reject(new TypeError("cors"))),
      );

      expect((await probeSgwLayer(ROOT, PIP)).access).toBe("unreachable");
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
    expect(url.endsWith("&BBOX={bbox-epsg-3857}")).toBe(true);
  });
});
