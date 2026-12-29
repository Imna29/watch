import type { InvitePort } from "~/realtime/watchParty/coordinator";
import { createRelationshipInvites } from "../relationship/invites";

let relationshipInvites: InvitePort | undefined;

/**
 * The process-wide Watch Party invites through Relationship
 * (`server/relationship/invites.ts`), created from server config on first use
 * (`server/plugins/relationship-invites.ts` creates them at startup).
 */
export function useRelationshipInvites() {
  relationshipInvites ??= createRelationshipInvites({ env: process.env });
  return relationshipInvites;
}
