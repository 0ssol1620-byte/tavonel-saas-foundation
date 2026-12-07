import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
  Why this exists. The migration of WO-LI-1 first shipped with `as $` where `as $$` was meant, and with
  `pg_catalog.extract(epoch from ...)`, which PostgreSQL does not parse. Nothing in the unit tests
  noticed, because they read the file only for its transition table, and there is no Postgres in the
  unit-test environment. This is the cheap guard that needs none: a lexer that follows PostgreSQL's
  own quoting rules (comments, '...', "...", nested block comments, $tag$...$tag$ bodies) and refuses
  a file whose quotes, bodies, parentheses or final statement do not close. It cannot prove the SQL
  is correct; the hosted DB rehearsal does that. It stops the whole class of "the file does not even
  tokenize" before a push.
*/

export type LexResult = { problems: string[]; statements: number };

export function lexSql(sql: string): LexResult {
  const problems: string[] = [];
  let statements = 0;
  const lineOf = (index: number) => sql.slice(0, index).split("\n").length;

  function lex(from: number, to: number, nested: boolean) {
    let depth = 0;
    let i = from;
    let pending = false;
    while (i < to) {
      const c = sql[i]!;
      const next = sql[i + 1];
      if (c === "-" && next === "-") { while (i < to && sql[i] !== "\n") i += 1; continue; }
      if (c === "/" && next === "*") {
        let level = 1;
        const opened = i;
        i += 2;
        while (i < to && level > 0) {
          if (sql[i] === "/" && sql[i + 1] === "*") { level += 1; i += 2; } else if (sql[i] === "*" && sql[i + 1] === "/") { level -= 1; i += 2; } else i += 1;
        }
        if (level > 0) problems.push(`unterminated block comment opened at line ${lineOf(opened)}`);
        continue;
      }
      if (c === "'") {
        const opened = i;
        i += 1;
        for (;;) {
          if (i >= to) { problems.push(`unterminated string opened at line ${lineOf(opened)}`); break; }
          if (sql[i] === "'") { if (sql[i + 1] === "'") { i += 2; continue; } i += 1; break; }
          i += 1;
        }
        pending = true;
        continue;
      }
      if (c === "\"") {
        const opened = i;
        i += 1;
        while (i < to && sql[i] !== "\"") i += 1;
        if (i >= to) problems.push(`unterminated identifier opened at line ${lineOf(opened)}`);
        i += 1;
        pending = true;
        continue;
      }
      if (c === "$") {
        const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64));
        const afterIdentifier = i > from && /[A-Za-z0-9_]/.test(sql[i - 1]!);
        if (tag && !afterIdentifier) {
          const close = sql.indexOf(tag[0], i + tag[0].length);
          if (close < 0 || close >= to) { problems.push(`unterminated ${tag[0]} body opened at line ${lineOf(i)}`); return; }
          lex(i + tag[0].length, close, true);
          i = close + tag[0].length;
          pending = true;
          continue;
        }
        if (next !== undefined && /[0-9]/.test(next)) { i += 2; pending = true; continue; }
        problems.push(`a lone "$" outside any quote at line ${lineOf(i)}`);
        i += 1;
        continue;
      }
      if (c === "(") depth += 1;
      else if (c === ")") { depth -= 1; if (depth < 0) { problems.push(`an unbalanced ")" at line ${lineOf(i)}`); depth = 0; } }
      else if (c === ";" && depth === 0 && !nested) { statements += 1; pending = false; }
      else if (!/\s/.test(c)) pending = true;
      i += 1;
    }
    if (depth !== 0) problems.push(`${depth} unclosed "(" ${nested ? "in a function body" : "at the end of the file"}`);
    if (pending && !nested) problems.push("the file ends inside a statement with no closing semicolon");
  }

  lex(0, sql.length, false);
  return { problems, statements };
}

const read = (relative: string) => readFileSync(resolve(import.meta.dirname, "../../..", relative), "utf8");
const MIGRATION = read("supabase/migrations/20261130013000_large_intake_runs.sql");
const ROLLBACK = read("supabase/drafts/rollback-20261130013000-large-intake-runs.sql");
const PGTAP = read("supabase/tests/large_intake_runs.sql");

describe("the SQL lexer (so the guard below can be trusted)", () => {
  it("accepts dollar bodies, tags, escaped quotes, comments and parameters", () => {
    const ok = "create function f(a text) returns text language sql as $body$ select 'it''s' || $1 -- ; ( \n$body$;\nselect \"a;b\" /* ( /* nested */ ; */;";
    expect(lexSql(ok)).toEqual({ problems: [], statements: 2 });
  });
  it("finds a single $ where $$ was meant, an unterminated body, a stray quote and a missing semicolon", () => {
    expect(lexSql("create function f() returns int language sql as $\n select 1;\n$$;").problems.join("|")).toMatch(/lone "\$"|unterminated/);
    expect(lexSql("select $$ abc;").problems.join("|")).toMatch(/unterminated \$\$ body/);
    expect(lexSql("select 'abc;").problems.join("|")).toMatch(/unterminated string/);
    expect(lexSql("select (1;").problems.join("|")).toMatch(/unclosed "\("/);
    expect(lexSql("select 1").problems.join("|")).toMatch(/no closing semicolon/);
  });
});

describe("the SQL files of WO-LI-1", () => {
  it("lex clean: every quote, body and parenthesis closes and every statement ends", () => {
    for (const [name, sql] of [["migration", MIGRATION], ["rollback", ROLLBACK], ["pgTAP", PGTAP]] as const) {
      expect(lexSql(sql), name).toMatchObject({ problems: [] });
    }
    expect(lexSql(MIGRATION).statements).toBeGreaterThan(20);
  });

  it("would have caught the typo that reached review: one $$ turned into $", () => {
    const at = MIGRATION.indexOf("as $$\n  select pg_catalog.jsonb_build_object");
    expect(at).toBeGreaterThan(0);
    const broken = `${MIGRATION.slice(0, at)}as $${MIGRATION.slice(at + 5)}`;
    expect(lexSql(broken).problems.length).toBeGreaterThan(0);
  });

  it("every function body opens and closes with the same $$", () => {
    expect((MIGRATION.match(/\$\$/g) ?? []).length % 2).toBe(0);
    expect(MIGRATION).not.toMatch(/\bas \$\s*$/m);
  });

  it("does not qualify the SQL keywords that PostgreSQL parses as syntax (a qualified name cannot take their argument forms)", () => {
    // `pg_catalog.extract(epoch from x)` is a syntax error at "from"; date_part('epoch', x) is the function form.
    expect(MIGRATION).not.toMatch(/pg_catalog\.(extract|substring|overlay|position|trim|collation|normalize|xmlelement)\s*\(/i);
  });

  it("runs every function with an empty search_path and qualifies what it calls", () => {
    const functions = MIGRATION.split(/create or replace function /).slice(1);
    expect(functions.length).toBe(8);
    for (const body of functions) expect(body.slice(0, body.indexOf("$$")), body.slice(0, 60)).toContain("set search_path = ''");
  });

  it("states a pgTAP plan equal to the assertions it contains", () => {
    const planned = Number(/select plan\((\d+)\);/.exec(PGTAP)![1]);
    const asserted = (PGTAP.match(/^select (ok|is|has_table)\(/gm) ?? []).length;
    expect(asserted).toBe(planned);
  });

  it("is safe to apply twice: tables are create-if-not-exists, functions are create-or-replace, nothing else is created", () => {
    expect(MIGRATION).not.toMatch(/^create (unique )?(table|index) (?!if not exists)/im);
    expect(MIGRATION).not.toMatch(/^create function /im);
    expect(MIGRATION).not.toMatch(/^create type |^alter type |^drop /im);
  });
});

// WO-LI-6: the batch ledger migration, its rollback draft and its pgTAP file get the same guard.
const WORKER_MIGRATION = read("supabase/migrations/20261207020000_large_intake_run_worker.sql");
const WORKER_ROLLBACK = read("supabase/drafts/rollback-20261207020000-large-intake-run-worker.sql");
const WORKER_PGTAP = read("supabase/tests/large_intake_run_worker.sql");

describe("the SQL files of WO-LI-6", () => {
  it("lex clean: every quote, body and parenthesis closes and every statement ends", () => {
    for (const [name, sql] of [["migration", WORKER_MIGRATION], ["rollback", WORKER_ROLLBACK], ["pgTAP", WORKER_PGTAP]] as const) {
      expect(lexSql(sql), name).toMatchObject({ problems: [] });
    }
    expect(lexSql(WORKER_MIGRATION).statements).toBeGreaterThan(15);
  });

  it("opens and closes every function body with the same $$, and runs every function with an empty search_path", () => {
    expect((WORKER_MIGRATION.match(/\$\$/g) ?? []).length % 2).toBe(0);
    const functions = WORKER_MIGRATION.split(/create or replace function /).slice(1);
    expect(functions.length).toBe(7);
    for (const body of functions) expect(body.slice(0, body.indexOf("$$")), body.slice(0, 60)).toContain("set search_path = ''");
    expect(WORKER_MIGRATION).not.toMatch(/pg_catalog\.(extract|substring|overlay|position|trim|collation|normalize|xmlelement)\s*\(/i);
  });

  it("states a pgTAP plan equal to the assertions it contains", () => {
    const planned = Number(/select plan\((\d+)\);/.exec(WORKER_PGTAP)![1]);
    const asserted = (WORKER_PGTAP.match(/^select (ok|is|has_table|pg_temp\.w_like)\(/gm) ?? []).length;
    expect(asserted).toBe(planned);
  });

  it("is safe to apply twice, takes the workspace lock in every writer, and grants nothing to a client role", () => {
    expect(WORKER_MIGRATION).not.toMatch(/^create (unique )?(table|index) (?!if not exists)/im);
    expect(WORKER_MIGRATION).not.toMatch(/^create function |^create type |^alter type |^drop /im);
    for (const writer of ["reserve", "settle", "release", "control"]) {
      const at = WORKER_MIGRATION.indexOf(`function public.${writer}_foundation_intake_`) >= 0
        ? WORKER_MIGRATION.indexOf(`function public.${writer}_foundation_intake_`)
        : WORKER_MIGRATION.indexOf(`function public.${writer}_foundation_intake_run`);
      expect(at, writer).toBeGreaterThan(0);
      expect(WORKER_MIGRATION.slice(at, WORKER_MIGRATION.indexOf("$$;", at + 40)), writer).toContain("pg_advisory_xact_lock");
    }
    expect(WORKER_MIGRATION).not.toMatch(/grant [^;]*\bto (anon|authenticated|public)\b/i);
    expect(WORKER_MIGRATION).toMatch(/revoke all on public\.foundation_intake_run_batches from public, anon, authenticated, service_role/);
  });

  it("refuses a rollback while a batch is reserved", () => {
    expect(WORKER_ROLLBACK).toMatch(/state = 'reserved'/);
    expect(WORKER_ROLLBACK).toMatch(/raise exception 'large_intake_run_worker_rollback_open_batches/);
  });
});
