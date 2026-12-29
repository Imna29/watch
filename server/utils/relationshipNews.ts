import type { NewsPort } from "~/realtime/watchParty/coordinator";
import { createRelationshipNews } from "../relationship/news";

let relationshipNews: NewsPort | undefined;

/**
 * The process-wide news to Relationship (`server/relationship/news.ts`),
 * created from server config on first use
 * (`server/plugins/relationship-news.ts` creates it at startup).
 */
export function useRelationshipNews() {
  relationshipNews ??= createRelationshipNews({ env: process.env });
  return relationshipNews;
}
