// The startup check: read Relationship's config now, so the server refuses to
// start (instead of failing the first Watch Party invite) when
// RELATIONSHIP_API_URL and RELATIONSHIP_SECRET are half set or malformed.
export default defineNitroPlugin(() => {
  useRelationshipInvites();
});
