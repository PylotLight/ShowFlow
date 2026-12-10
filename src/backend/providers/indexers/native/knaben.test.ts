import { test, expect, describe } from "bun:test";
import { KnabenIndexer } from "./knaben";

function hit(overrides: Record<string, unknown> = {}) {
  return {
    title: "[Doomdos] - Kashita Maryoku wa Revo Barai de Kyousei Choushuu - S01E09 [1080p IQ WEB-DL]",
    bytes: 311_000_000,
    seeders: 4,
    peers: 7,
    hash: "ABC123",
    magnetUrl: "magnet:?xt=urn:btih:abc123",
    link: null,
    date: "2026-11-29T00:00:00+00:00",
    category: "Anime",
    categoryId: [6000000],
    tracker: "Nyaa.si",
    trackerId: "nyaasi",
    virusDetection: 0,
    id: "hit-1",
    details: "https://nyaa.si/view/2191461",
    ...overrides,
  };
}

const parse = (hits: unknown[]) =>
  (new KnabenIndexer() as any).parseResponse({ hits });

describe("KnabenIndexer infoUrl", () => {
  test("the details page is the release page", () => {
    const [r] = parse([hit()]);
    expect(r.infoUrl).toBe("https://nyaa.si/view/2191461");
    // downloadUrl keeps its old meaning (link, else details) for the grab path.
    expect(r.downloadUrl).toBe("https://nyaa.si/view/2191461");
    expect(r.magnetUrl).toBe("magnet:?xt=urn:btih:abc123");
  });

  test("a download link does not become the page", () => {
    const [r] = parse([hit({ link: "https://example.com/download/1.torrent" })]);
    expect(r.infoUrl).toBe("https://nyaa.si/view/2191461");
    expect(r.downloadUrl).toBe("https://example.com/download/1.torrent");
  });

  test("no details page means no infoUrl, never the magnet", () => {
    const [r] = parse([hit({ details: null })]);
    expect(r.infoUrl).toBe("");
    const [r2] = parse([hit({ details: "magnet:?xt=urn:btih:abc123" })]);
    expect(r2.infoUrl).toBe("");
  });
});
