import { test, expect, describe } from "bun:test";
import { releasePageUrl } from "./releaseUrl";

describe("releasePageUrl", () => {
  test("keeps absolute http(s) release pages", () => {
    expect(releasePageUrl("https://nyaa.si/view/2191461")).toBe("https://nyaa.si/view/2191461");
    expect(releasePageUrl("http://example.com/torrent/123")).toBe("http://example.com/torrent/123");
    expect(releasePageUrl("  https://example.com/t/1  ")).toBe("https://example.com/t/1");
  });

  test("rejects magnets, empty values and non-web schemes", () => {
    expect(releasePageUrl("magnet:?xt=urn:btih:abc")).toBeNull();
    expect(releasePageUrl("")).toBeNull();
    expect(releasePageUrl("   ")).toBeNull();
    expect(releasePageUrl("javascript:alert(1)")).toBeNull();
    expect(releasePageUrl("data:text/html,hi")).toBeNull();
  });

  test("rejects relative paths and non-strings", () => {
    expect(releasePageUrl("/torrent/123")).toBeNull();
    expect(releasePageUrl("nyaa.si/view/1")).toBeNull();
    expect(releasePageUrl(undefined)).toBeNull();
    expect(releasePageUrl(null)).toBeNull();
    expect(releasePageUrl(42)).toBeNull();
  });
});
