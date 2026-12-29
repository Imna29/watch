import type { Viewer } from "../../../models/Viewer";
import type { TitleRef } from "../../../realtime/presence/protocol";
import type { JoinedParty, NewsPort } from "../../../realtime/watchParty/coordinator";

/** The News port, keeping what was told in memory. */
export interface FakeNews extends NewsPort {
  /** Every invite, in order. */
  readonly invites: { starter: Viewer; title: TitleRef }[];
  /** What was told of Watch Parties that both joined, in order. */
  readonly parties: JoinedParty[];
  /** Telling anything fails from now on, as when Relationship is down. */
  fail(): void;
}

export function createFakeNews(): FakeNews {
  const invites: FakeNews["invites"] = [];
  const parties: FakeNews["parties"] = [];
  let failing = false;
  const requireUp = () => {
    if (failing) throw new Error("Relationship is down");
  };
  return {
    invites,
    parties,
    fail() {
      failing = true;
    },
    async invited(starter, title) {
      requireUp();
      invites.push({ starter, title });
    },
    async joined(party) {
      requireUp();
      parties.push(party);
    },
  };
}
