/**
 * Watch Party invites through Relationship, the Viewers' other app
 * (github.com/Imna-Digital/relationship): this site cannot notify anyone,
 * so Relationship notifies the other Viewer on their phone. It lets this
 * server in by a secret that both have in their config.
 */
import type { Viewer } from "../../models/Viewer";
import type { InvitePort } from "../../realtime/watchParty/coordinator";

/** What Relationship calls each Viewer: the animal that stands for them there. */
const ANIMALS: Record<Viewer, string> = { giorgi: "panda", mariam: "kitty" };
const TIMEOUT_MS = 10_000;

export interface RelationshipInvitesOptions {
  /** Server config, usually `process.env`. */
  env: Record<string, string | undefined>;
  /** The `fetch` that reaches Relationship; the global one by default (tests pass a fake). */
  fetch?: typeof globalThis.fetch;
}

/**
 * Throws, so the server refuses to start, when Relationship is half
 * configured or its address is malformed. With neither `RELATIONSHIP_API_URL`
 * nor `RELATIONSHIP_SECRET`, invites only show on this site.
 */
export function createRelationshipInvites({
  env,
  fetch = globalThis.fetch,
}: RelationshipInvitesOptions): InvitePort {
  const relationship = readConfig(env);

  return {
    async send(starter, title) {
      if (!relationship) return;
      const response = await fetch(new URL("/watch/invites", relationship.apiUrl), {
        method: "POST",
        headers: { authorization: `Bearer ${relationship.secret}`, "content-type": "application/json" },
        body: JSON.stringify({ from: ANIMALS[starter], title: title.name }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`Relationship answered ${response.status} to a Watch Party invite.`);
    },
  };
}

function readConfig(env: RelationshipInvitesOptions["env"]) {
  const apiUrl = env.RELATIONSHIP_API_URL?.trim() ?? "";
  const secret = env.RELATIONSHIP_SECRET?.trim() ?? "";
  if (!apiUrl && !secret) return null;
  if (!secret) throw new Error("RELATIONSHIP_API_URL is set but RELATIONSHIP_SECRET is not: set both or neither.");
  if (!apiUrl) throw new Error("RELATIONSHIP_SECRET is set but RELATIONSHIP_API_URL is not: set both or neither.");
  if (!/^https?:\/\//.test(apiUrl) || !URL.canParse(apiUrl)) {
    throw new Error(`RELATIONSHIP_API_URL must be an http(s) address, not "${apiUrl}".`);
  }
  return { apiUrl, secret };
}
