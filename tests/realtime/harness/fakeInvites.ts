import type { Viewer } from "../../../models/Viewer";
import type { InvitePort } from "../../../realtime/watchParty/coordinator";
import type { TitleRef } from "../../../realtime/presence/protocol";

/** The Invite port, keeping what was sent in memory. */
export interface FakeInvites extends InvitePort {
  /** Every invite sent, in order. */
  readonly sent: { starter: Viewer; title: TitleRef }[];
  /** Every invite from now on fails, as when Relationship is down. */
  fail(): void;
}

export function createFakeInvites(): FakeInvites {
  const sent: FakeInvites["sent"] = [];
  let failing = false;
  return {
    sent,
    fail() {
      failing = true;
    },
    async send(starter, title) {
      if (failing) throw new Error("Relationship is down");
      sent.push({ starter, title });
    },
  };
}
