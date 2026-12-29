/**
 * What becomes of a Watch Party, told to Relationship, the Viewers' other
 * app (github.com/Imna-Digital/relationship). It notifies a Viewer of an
 * invite on their phone, which this site cannot, shows both watching while
 * they do, and offers to save the evening as a memory. It lets this server in
 * by a secret that both have in their config.
 */
import type { Viewer } from "../../models/Viewer";
import type { NewsPort } from "../../realtime/watchParty/coordinator";

/** What Relationship calls each Viewer: the animal that stands for them there. */
const ANIMALS: Record<Viewer, string> = { giorgi: "panda", mariam: "kitty" };
const TIMEOUT_MS = 10_000;

export interface RelationshipNewsOptions {
  /** Server config, usually `process.env`. */
  env: Record<string, string | undefined>;
  /** The `fetch` that reaches Relationship; the global one by default (tests pass a fake). */
  fetch?: typeof globalThis.fetch;
}

/**
 * Throws, so the server refuses to start, when Relationship is half
 * configured or its address is malformed. With neither `RELATIONSHIP_API_URL`
 * nor `RELATIONSHIP_SECRET`, nobody is told anything.
 */
export function createRelationshipNews({ env, fetch = globalThis.fetch }: RelationshipNewsOptions): NewsPort {
  const relationship = readConfig(env);

  async function tell(method: "POST" | "PUT", path: string, news: object) {
    if (!relationship) return;
    const response = await fetch(new URL(path, relationship.apiUrl), {
      method,
      headers: { authorization: `Bearer ${relationship.secret}`, "content-type": "application/json" },
      body: JSON.stringify(news),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Relationship answered ${response.status} to ${method} ${path}.`);
  }

  return {
    invited(starter, title) {
      return tell("POST", "/watch/invites", { from: ANIMALS[starter], title: title.name });
    },
    joined({ id, title, startedAt, endedAt }) {
      return tell("PUT", `/watch/parties/${id}`, {
        title: title.name,
        startedAt: new Date(startedAt).toISOString(),
        endedAt: endedAt === null ? null : new Date(endedAt).toISOString(),
      });
    },
  };
}

function readConfig(env: RelationshipNewsOptions["env"]) {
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
