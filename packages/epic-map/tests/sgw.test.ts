import { describe, expect, it } from "vitest";
import { normaliseSgwRoot } from "@/utils/sgw";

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
