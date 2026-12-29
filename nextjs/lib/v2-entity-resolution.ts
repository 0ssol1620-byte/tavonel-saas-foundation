/*
  Deterministic entity resolution over one workspace's registry (v2). Pure: no I/O, and it never writes or merges.

  Matching is exact equality of a normalised identifier or alias. There is no fuzzy, prefix, suffix-stripping or
  embedding match. The caller passes only the registry rows the person asking may see, so candidates cannot name
  anything else.

  Rules, fail closed:
  - CIK, LEI, ISIN: one hit is `confirmed` only when a person or the source's own metadata supplied the value and the
    registry entity is itself confirmed; a value a model read stays `proposed`.
  - Ticker or alias: one hit is only ever `proposed` (tickers are reused, names repeat).
  - Two or more possible entities, or evidence pointing at different entities, is `ambiguous`: no entity is chosen.
*/

export const STRONG_SCHEMES = ["cik", "lei", "isin"] as const;
export const ENTITY_KEY_SCHEMES = [...STRONG_SCHEMES, "ticker", "alias"] as const;

export type StrongScheme = (typeof STRONG_SCHEMES)[number];
export type EntityKeyScheme = (typeof ENTITY_KEY_SCHEMES)[number];
export type EntityStatus = "confirmed" | "proposed" | "ambiguous";

export type RegistryEntity = { entityId: string; canonicalName: string; status: EntityStatus };
export type RegistryEntityKey = { entityId: string; scheme: EntityKeyScheme; normalizedKey: string };

export type EntityMention = {
  name?: string;
  identifiers?: Partial<Record<StrongScheme | "ticker", string>>;
  /** Who supplied the identifiers. Unstated is treated as a model. */
  identifierSource?: "person" | "source_metadata" | "model";
};

export type Resolution =
  | { outcome: "confirmed" | "proposed"; entityId: string; candidates: string[]; matchedBy: EntityKeyScheme }
  | { outcome: "ambiguous"; entityId: null; candidates: string[] }
  | { outcome: "unknown"; entityId: null; candidates: [] };

// ISO 17442 (mod 97) and ISO 6166 (Luhn over the letter-expanded string): one misread character fails the check.
const letterValues = (value: string) => [...value].map((c) => parseInt(c, 36).toString()).join("");

function validLei(value: string): boolean {
  if (!/^[A-Z0-9]{18}\d{2}$/.test(value)) return false;
  let remainder = 0;
  for (const digit of letterValues(value)) remainder = (remainder * 10 + Number(digit)) % 97;
  return remainder === 1;
}

function validIsin(value: string): boolean {
  if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(value)) return false;
  const sum = [...letterValues(value)].reverse().reduce((total, digit, index) => {
    const n = Number(digit) * (index % 2 === 1 ? 2 : 1);
    return total + (n > 9 ? n - 9 : n);
  }, 0);
  return sum % 10 === 0;
}

/** The comparison form stored in `registry_entity_keys.normalized_key`, or null when the value is not one. */
export function normalizeEntityKey(scheme: EntityKeyScheme, value: string): string | null {
  const text = value.normalize("NFKC").trim();
  if (scheme === "alias") {
    const alias = text.toLowerCase().replace(/[.,'’]/g, "").replace(/[\p{Cc}\s]+/gu, " ").trim();
    return alias.length > 0 && alias.length <= 200 ? alias : null;
  }
  const upper = text.toUpperCase();
  if (scheme === "cik") {
    const digits = /^(?:CIK[\s:#-]*)?(\d{1,10})$/.exec(upper)?.[1];
    return digits && Number(digits) > 0 ? digits.padStart(10, "0") : null;
  }
  if (scheme === "ticker") return /^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(upper) ? upper : null;
  const compact = upper.replace(/[\s-]/g, "");
  return (scheme === "lei" ? validLei(compact) : validIsin(compact)) ? compact : null;
}

export function resolveEntity(
  mention: EntityMention,
  entities: readonly RegistryEntity[],
  keys: readonly RegistryEntityKey[],
): Resolution {
  const byId = new Map(entities.map((entity) => [entity.entityId, entity]));
  const hits = (scheme: EntityKeyScheme, normalized: string) =>
    new Set(keys.filter((key) => key.scheme === scheme && key.normalizedKey === normalized && byId.has(key.entityId))
      .map((key) => key.entityId));

  const supplied = new Map<EntityKeyScheme, string>();
  for (const scheme of [...STRONG_SCHEMES, "ticker"] as const) {
    const normalized = normalizeEntityKey(scheme, mention.identifiers?.[scheme] ?? "");
    if (normalized) supplied.set(scheme, normalized);
  }
  // An entity that already holds a different CIK, LEI or ISIN than the one supplied is not the one meant.
  const contradicts = (entityId: string) => STRONG_SCHEMES.some((scheme) => {
    const wanted = supplied.get(scheme);
    if (!wanted) return false;
    const held = keys.filter((key) => key.entityId === entityId && key.scheme === scheme);
    return held.length > 0 && held.every((key) => key.normalizedKey !== wanted);
  });

  const alias = normalizeEntityKey("alias", mention.name ?? "");
  const nameHits = new Set<string>();
  if (alias) {
    for (const entityId of hits("alias", alias)) nameHits.add(entityId);
    for (const entity of entities) {
      if (normalizeEntityKey("alias", entity.canonicalName) === alias) nameHits.add(entity.entityId);
    }
  }

  const evidence: { scheme: EntityKeyScheme; ids: Set<string> }[] = [];
  for (const [scheme, value] of supplied) evidence.push({ scheme, ids: hits(scheme, value) });
  evidence.push({ scheme: "alias", ids: nameHits });

  const strong = evidence.filter((e) => (STRONG_SCHEMES as readonly string[]).includes(e.scheme) && e.ids.size > 0);
  // With a strong hit, the weak evidence only has to agree with it; without one, only uncontradicted entities remain.
  const found = (strong.length > 0 ? strong : evidence)
    .map((e) => ({ scheme: e.scheme, ids: [...e.ids].filter((id) => strong.length > 0 || !contradicts(id)) }))
    .filter((e) => e.ids.length > 0);
  if (found.length === 0) return { outcome: "unknown", entityId: null, candidates: [] };

  const candidates = [...new Set(found.flatMap((e) => e.ids))].sort();
  // Every kind of evidence that found something has to leave the same single entity standing.
  const agreed = candidates.filter((id) => found.every((e) => e.ids.includes(id)));
  const weakDisagrees = strong.length > 0 && evidence.some((e) =>
    !strong.includes(e) && e.ids.size > 0 && !strong.every((s) => [...s.ids].some((id) => e.ids.has(id))));
  if (agreed.length !== 1 || weakDisagrees) {
    const all = weakDisagrees ? [...new Set(evidence.flatMap((e) => [...e.ids]))].sort() : candidates;
    return { outcome: "ambiguous", entityId: null, candidates: all };
  }

  const entityId = agreed[0];
  const entity = byId.get(entityId)!;
  if (entity.status === "ambiguous" || (strong.length > 0 && contradicts(entityId))) {
    return { outcome: "ambiguous", entityId: null, candidates: [entityId] };
  }
  const confirmed = strong.length > 0 && entity.status === "confirmed"
    && (mention.identifierSource === "person" || mention.identifierSource === "source_metadata");
  return { outcome: confirmed ? "confirmed" : "proposed", entityId, candidates: [entityId], matchedBy: found[0].scheme };
}
