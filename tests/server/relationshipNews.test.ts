import { describe, expect, it, vi } from "vitest";
import { WatchPlaylistItemType } from "../../models/apiModels/watch/Playlist";
import { createRelationshipNews } from "../../server/relationship/news";

const SECRET = "test-relationship-secret-0123456789";
const API_URL = "https://api.relationship.example";
const DUNE = { contentType: WatchPlaylistItemType.MOVIE, tmdbId: 438631, name: "Dune" };

function setUp(env: Record<string, string | undefined>, status = 204) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status }));
  return { fetch, news: createRelationshipNews({ env, fetch }) };
}

describe("the news to Relationship", () => {
  it.each([
    ["giorgi", "panda"],
    ["mariam", "kitty"],
  ] as const)("says what %s invites to, as the %s", async (starter, animal) => {
    const { fetch, news } = setUp({ RELATIONSHIP_API_URL: API_URL, RELATIONSHIP_SECRET: SECRET });

    await news.invited(starter, DUNE);

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, request] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.relationship.example/watch/invites");
    expect(request).toMatchObject({
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
    });
    expect(JSON.parse(String(request?.body))).toEqual({ from: animal, title: "Dune" });
  });

  it.each([
    [null, null],
    [Date.UTC(2026, 11, 29, 20, 35), "2026-12-29T20:35:00.000Z"],
  ])("says when both joined, and that it ended at %s", async (endedAt, told) => {
    const { fetch, news } = setUp({ RELATIONSHIP_API_URL: API_URL, RELATIONSHIP_SECRET: SECRET });

    await news.joined({ id: "mjq2k-1", title: DUNE, startedAt: Date.UTC(2026, 11, 29, 18), endedAt });

    const [url, request] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.relationship.example/watch/parties/mjq2k-1");
    expect(request).toMatchObject({ method: "PUT", headers: { authorization: `Bearer ${SECRET}` } });
    expect(JSON.parse(String(request?.body))).toEqual({
      title: "Dune",
      startedAt: "2026-12-29T18:00:00.000Z",
      endedAt: told,
    });
  });

  it("fails when Relationship refuses it", async () => {
    const { news } = setUp({ RELATIONSHIP_API_URL: API_URL, RELATIONSHIP_SECRET: SECRET }, 401);

    await expect(news.invited("giorgi", DUNE)).rejects.toThrow("401");
  });

  it("goes nowhere when Relationship is not configured", async () => {
    const { fetch, news } = setUp({ RELATIONSHIP_API_URL: "", RELATIONSHIP_SECRET: "" });

    await news.invited("giorgi", DUNE);

    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses an address without its secret, or a secret without an address", () => {
    expect(() => setUp({ RELATIONSHIP_API_URL: API_URL })).toThrow(/RELATIONSHIP_SECRET/);
    expect(() => setUp({ RELATIONSHIP_SECRET: SECRET })).toThrow(/RELATIONSHIP_API_URL/);
  });

  it.each(["api.relationship.example", "https://"])("refuses %s as an address", (address) => {
    expect(() => setUp({ RELATIONSHIP_API_URL: address, RELATIONSHIP_SECRET: SECRET })).toThrow(
      /RELATIONSHIP_API_URL/,
    );
  });
});
