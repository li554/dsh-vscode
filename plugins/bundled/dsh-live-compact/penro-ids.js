// Session, cut and fold IDs are always single identifiers.
export const validId = (id) => typeof id === "string" && /^[A-Za-z0-9_@.-]{1,240}$/.test(id) && !id.includes("..");

// Responses adapters pair a call ID with its item ID. Keep both parts
// in the ingress key; only the digest of that key is used as a file name.
export function validArchiveId(kind, id) {
  if (kind !== "ingress") return validId(id);
  if (typeof id !== "string" || id.length > 240) return false;
  const parts = id.split("|");
  return parts.length <= 2 && parts.every(validId);
}
