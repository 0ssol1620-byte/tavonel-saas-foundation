import { COLLECTION_ID_PATTERN } from "./immutable-keys";

/*
  WO-MCP-3G: the one pure rule about a World set, kept apart from lib/remote-mcp-world-grants.ts (which reads the World store) so that
  lib/remote-mcp.ts, which every OAuth route and the key store's callers import, never pulls the store into their graph.
*/

export const WORLD_GRANT_MAX_WORLDS = 50;

/** The World ids a request named, validated: 1..50, each a collection id, no repeat, sorted. Null for anything else. */
export function parseWorldIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > WORLD_GRANT_MAX_WORLDS) return null;
  if (!value.every((id) => typeof id === "string" && COLLECTION_ID_PATTERN.test(id))) return null;
  const unique = [...new Set(value as string[])].sort();
  return unique.length === value.length ? unique : null;
}
