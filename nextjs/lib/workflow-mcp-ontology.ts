import { DISALLOWED_LABEL_CHARACTERS, PROPOSED_CLASS_NAME_MAX } from "./ontology-class-rename-preview";
import { requestDigest } from "./workflow-mcp";

/*
  The World schema a person can propose changes to through the Workflow MCP: the vocabulary (kinds of
  things, and the links allowed between them), and the pure rules a proposed change must pass.

  Nothing here is read by a compiler. A draft is a record for a person to review; there is no function,
  table column or tool that makes one live.

  The built-in vocabulary is written out rather than imported so the MCP route does not load the
  compiler; workflow-mcp-ontology.test.ts holds it to GENERIC_MIXED_CORPUS_BLUEPRINT and
  RELATION_ENDPOINTS.
*/

export type SchemaRelation = { name: string; from: string; to: string };
export type WorldSchema = { classes: string[]; relations: SchemaRelation[] };

export const BUILT_IN_WORLD_SCHEMA: WorldSchema = {
  classes: ["Document", "Topic", "Entity", "Claim", "Evidence", "Asset"],
  relations: [
    { name: "discusses_topic", from: "Document", to: "Topic" },
    { name: "mentions_entity", from: "Document", to: "Entity" },
    { name: "supported_by", from: "Claim", to: "Evidence" },
    { name: "mentions", from: "Claim", to: "Entity" },
    { name: "supplies", from: "Entity", to: "Entity" },
    { name: "purchases_from", from: "Entity", to: "Entity" },
    { name: "contradicts", from: "Claim", to: "Claim" },
  ],
};

/** Every claim has to stay traceable to its source: these cannot be renamed, removed or re-pointed. */
export const PROTECTED_CLASSES: readonly string[] = ["Document", "Claim", "Evidence"];
export const PROTECTED_RELATIONS: readonly string[] = ["supported_by"];

export const SCHEMA_OPS = ["add_class", "rename_class", "remove_class", "add_relation", "rename_relation", "set_relation_ends", "remove_relation"] as const;
export type SchemaOp = (typeof SCHEMA_OPS)[number];
export type SchemaChange = { op: SchemaOp; name: string; new_name?: string; from?: string; to?: string; why?: string };

export const MAX_SCHEMA_CHANGES = 20;

/** The fields each op takes beside op, name and why. */
const FIELDS: Record<SchemaOp, readonly ("new_name" | "from" | "to")[]> = {
  add_class: [], rename_class: ["new_name"], remove_class: [],
  add_relation: ["from", "to"], rename_relation: ["new_name"], set_relation_ends: ["from", "to"], remove_relation: [],
};

export type SchemaProblem = { change: number; code: string; message: string };
export type SchemaEvaluation = {
  valid: boolean;
  problems: SchemaProblem[];
  /** One plain sentence per accepted change, for the person who reviews it. */
  review: string[];
  schema: WorldSchema;
  changes: SchemaChange[];
};

export const schemaDigest = (schema: WorldSchema): string => requestDigest(schema);

const NAME = /^\p{L}[\p{L}\p{N} _-]*$/u;
const clean = (value: string) => value.normalize("NFC").trim().replace(/ +/g, " ");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const goodName = (value: string) => value.length > 0 && Array.from(value).length <= PROPOSED_CLASS_NAME_MAX && NAME.test(value);

/**
 * Applies the changes in order to a copy of `base`. A change that breaks a rule is reported and skipped,
 * so one answer lists every problem; `valid` is true only when none did.
 */
export function evaluateSchemaChanges(changes: readonly SchemaChange[], base: WorldSchema = BUILT_IN_WORLD_SCHEMA): SchemaEvaluation {
  const classes = [...base.classes];
  const relations = base.relations.map((relation) => ({ ...relation }));
  const problems: SchemaProblem[] = [];
  const review: string[] = [];
  const accepted: SchemaChange[] = [];
  const findClass = (name: string) => classes.find((entry) => same(entry, name));
  const findRelation = (name: string) => relations.find((entry) => same(entry.name, name));

  changes.forEach((raw, index) => {
    const fail = (code: string, message: string) => { problems.push({ change: index, code, message }); };
    const change: SchemaChange = { op: raw.op, name: clean(raw.name) };
    for (const field of ["new_name", "from", "to"] as const) {
      const value = raw[field] === undefined ? undefined : clean(raw[field]!);
      if (FIELDS[raw.op].includes(field)) {
        if (value === undefined) return fail("FIELD_MISSING", `${raw.op} needs ${field}.`);
        change[field] = value;
      } else if (value !== undefined) return fail("FIELD_NOT_USED", `${raw.op} does not take ${field}.`);
    }
    if (raw.why !== undefined) {
      if (DISALLOWED_LABEL_CHARACTERS.test(raw.why)) return fail("TEXT_INVALID", "why must be one line of plain text.");
      change.why = raw.why.trim();
    }
    for (const value of [change.name, change.new_name, change.from, change.to]) {
      if (value !== undefined && !goodName(value)) return fail("NAME_INVALID", `Use a short name: letters, numbers, spaces, - or _, starting with a letter (at most ${PROPOSED_CLASS_NAME_MAX}).`);
    }

    const kind = change.op.endsWith("_class") ? "class" : "relation";
    const found = kind === "class" ? findClass(change.name) : findRelation(change.name)?.name;
    if (change.op.startsWith("add_")) {
      if (found !== undefined) return fail("NAME_TAKEN", `${found} already exists.`);
    } else if (found === undefined) {
      return fail("NOT_FOUND", `There is no ${kind === "class" ? "kind" : "link"} called ${change.name}.`);
    } else {
      change.name = found;
      if ((kind === "class" ? PROTECTED_CLASSES : PROTECTED_RELATIONS).includes(found)) {
        return fail("PROTECTED", `${found} keeps every claim traceable to its source and cannot be changed.`);
      }
    }
    if (change.new_name !== undefined) {
      if (change.new_name === change.name) return fail("NO_CHANGE", `${change.name} already has that name.`);
      const other = kind === "class" ? findClass(change.new_name) : findRelation(change.new_name)?.name;
      // A change of letter case only is a rename of the same thing, not a collision.
      if (other !== undefined && other !== change.name) return fail("NAME_TAKEN", `${other} already exists.`);
    }
    if (change.from !== undefined) {
      const from = findClass(change.from);
      const to = findClass(change.to!);
      if (from === undefined || to === undefined) return fail("END_NOT_FOUND", `Both ends of a link must be existing kinds; add ${from === undefined ? change.from : change.to} first.`);
      change.from = from;
      change.to = to;
    }

    switch (change.op) {
      case "add_class":
        classes.push(change.name);
        review.push(`Add a new kind of thing: ${change.name}.`);
        break;
      case "rename_class": {
        const next = change.new_name!;
        classes[classes.indexOf(change.name)] = next;
        for (const relation of relations) {
          if (relation.from === change.name) relation.from = next;
          if (relation.to === change.name) relation.to = next;
        }
        review.push(`Rename ${change.name} to ${next}.`);
        break;
      }
      case "remove_class": {
        const used = relations.filter((relation) => relation.from === change.name || relation.to === change.name);
        if (used.length > 0) return fail("STILL_USED", `${change.name} is used by ${used.map((relation) => relation.name).join(", ")}. Remove or re-point those links first.`);
        classes.splice(classes.indexOf(change.name), 1);
        review.push(`Remove the kind ${change.name}.`);
        break;
      }
      case "add_relation":
        relations.push({ name: change.name, from: change.from!, to: change.to! });
        review.push(`Add a link: ${change.from} ${change.name} ${change.to}.`);
        break;
      case "rename_relation":
        findRelation(change.name)!.name = change.new_name!;
        review.push(`Rename the link ${change.name} to ${change.new_name}.`);
        break;
      case "set_relation_ends": {
        const relation = findRelation(change.name)!;
        if (relation.from === change.from && relation.to === change.to) return fail("NO_CHANGE", `${change.name} already connects those kinds.`);
        review.push(`Change the link ${change.name} from ${relation.from} -> ${relation.to} to ${change.from} -> ${change.to}.`);
        relation.from = change.from!;
        relation.to = change.to!;
        break;
      }
      case "remove_relation":
        relations.splice(relations.findIndex((relation) => relation.name === change.name), 1);
        review.push(`Remove the link ${change.name}.`);
        break;
    }
    accepted.push(change);
  });

  return { valid: problems.length === 0, problems, review, schema: { classes, relations }, changes: accepted };
}
