import { describe, expect, it, vi } from "vitest";
import { WatchPlaylistItemType } from "../../models/apiModels/watch/Playlist";
import { createRelationshipInvites } from "../../server/relationship/invites";

const SECRET = "test-relationship-secret-0123456789";
const API_URL = "https://api.relationship.example";
const DUNE = { contentType: WatchPlaylistItemType.MOVIE, tmdbId: 438631, name: "Dune" };

function setUp(env: Record<string, string | undefined>, status = 204) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status }));
  return { fetch, invites: createRelationshipInvites({ env, fetch }) };
}

describe("Watch Party invites through Relationship", () => {
  it.each([
    ["giorgi", "panda"],
    ["mariam", "kitty"],
  ] as const)("say what %s started, as the %s", async (starter, animal) => {
    const { fetch, invites } = setUp({ RELATIONSHIP_API_URL: API_URL, RELATIONSHIP_SECRET: SECRET });

    await invites.send(starter, DUNE);

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, request] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.relationship.example/watch/invites");
    expect(request).toMatchObject({
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
    });
    expect(JSON.parse(String(request?.body))).toEqual({ from: animal, title: "Dune" });
  });

  it("fail when Relationship refuses them", async () => {
    const { invites } = setUp({ RELATIONSHIP_API_URL: API_URL, RELATIONSHIP_SECRET: SECRET }, 401);

    await expect(invites.send("giorgi", DUNE)).rejects.toThrow("401");
  });

  it("go nowhere when Relationship is not configured", async () => {
    const { fetch, invites } = setUp({ RELATIONSHIP_API_URL: "", RELATIONSHIP_SECRET: "" });

    await invites.send("giorgi", DUNE);

    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuse an address without its secret, or a secret without an address", () => {
    expect(() => setUp({ RELATIONSHIP_API_URL: API_URL })).toThrow(/RELATIONSHIP_SECRET/);
    expect(() => setUp({ RELATIONSHIP_SECRET: SECRET })).toThrow(/RELATIONSHIP_API_URL/);
  });

  it.each(["api.relationship.example", "https://"])("refuse %s as an address", (address) => {
    expect(() => setUp({ RELATIONSHIP_API_URL: address, RELATIONSHIP_SECRET: SECRET })).toThrow(
      /RELATIONSHIP_API_URL/,
    );
  });
});
