import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkSql, lexStatements, type SqlKind } from "./sql-static-gate";

/*
  The local SQL gate (lib/sql-static-gate.ts): the failures it must catch (each built as a mutant of a good file), and the proof that it has no
  false positive over every migration, rollback draft and pgTAP file in the repository.
*/

const supabase = resolve(import.meta.dirname, "../../supabase");
const read = (dir: string, name: string) => readFileSync(resolve(supabase, dir, name), "utf8");
const rules = (sql: string, kind: SqlKind) => checkSql(sql, kind).map((p) => p.rule);

describe("over the repository", () => {
  for (const [dir, kind] of [["migrations", "migration"], ["drafts", "draft"], ["tests", "pgtap"]] as const) {
    it(`finds nothing in any ${dir} file`, () => {
      const files = readdirSync(resolve(supabase, dir)).filter((name) => name.endsWith(".sql"));
      expect(files.length).toBeGreaterThan(5);
      const found = files.map((name) => [name, checkSql(read(dir, name), kind)] as const).filter(([, problems]) => problems.length > 0);
      expect(found).toEqual([]);
    });
  }
});

describe("the files of WO-CN-05 and WO-CN-06 specifically", () => {
  const migrations = ["20261201000000_source_grants.sql", "20261201000100_ingest_plans.sql"];
  it.each(migrations)("%s is one begin, one commit last, no repeated create, balanced quotes", (name) => {
    const sql = read("migrations", name);
    expect(checkSql(sql, "migration", { requireTransaction: true })).toEqual([]);
    expect(sql.match(/^commit;/gm)).toHaveLength(1);
    expect(sql.match(/^begin;/gm)).toHaveLength(1);
    // The two regular expressions a heredoc once cut before their closing `$'`.
    if (name.includes("source_grants")) expect(sql).toContain("{1,64}$' then raise exception 'source_grant_request_invalid'");
  });
  it.each(["source_grants.sql", "ingest_plans.sql"])("pgTAP %s declares the plan it runs", (name) => {
    expect(checkSql(read("tests", name), "pgtap")).toEqual([]);
  });
});

describe("what it refuses", () => {
  const good = read("migrations", "20261201000100_ingest_plans.sql");
  const body = good.slice(good.indexOf("begin;") + "begin;".length, good.lastIndexOf("commit;"));

  it("the tail pasted again after the commit (the 2026-12-06 defect)", () => {
    const pasted = `${good}${body}\ncommit;\n${body}\ncommit;\n`;
    const found = rules(pasted, "migration");
    expect(found).toContain("commit_count");
    expect(found).toContain("duplicate_create");
  });

  it("anything after the last commit, a second begin, a missing commit, a missing begin", () => {
    expect(rules(`${good}\nselect 1;\n`, "migration")).toContain("after_commit");
    expect(rules(good.replace("commit;", "begin;\ncommit;"), "migration")).toContain("begin_count");
    expect(rules(good.replace(/\ncommit;\s*$/, "\n"), "migration")).toContain("commit_count");
    expect(rules(good.replace(/^begin;/m, "-- begin;"), "migration")).toContain("begin_count");
  });

  it("a string cut before its closing quote, and the dollar sign a heredoc ate", () => {
    const eaten = read("migrations", "20261201000000_source_grants.sql").replace("{1,64}$' then", "{1,64} then");
    expect(checkSql(eaten, "migration").length).toBeGreaterThan(0);
    expect(rules("begin;\nselect 'open;\ncommit;\n", "migration")).toContain("unterminated_string");
  });

  it("an unbalanced dollar quote, a mismatched tag, an unclosed block comment", () => {
    expect(rules("begin;\ncreate function f() returns int language sql as $$ select 1;\ncommit;\n", "migration")).toContain("unbalanced_dollar_quote");
    expect(rules("begin;\ncreate function f() returns int language sql as $a$ select 1; $b$;\ncommit;\n", "migration")).toContain("unbalanced_dollar_quote");
    expect(rules("begin;\n/* never closed\ncommit;\n", "migration")).toContain("unterminated_comment");
  });

  it("a semicolon, a quote or a comment marker inside a string or a dollar body is not structure", () => {
    const sql = "begin;\ncreate function f() returns text language sql as $$ select 'a;b'; -- not a comment\n$$;\ncomment on function f() is 'x -- y; /* z';\ncommit;\n";
    expect(rules(sql, "migration")).toEqual([]);
    expect(lexStatements(sql).statements).toHaveLength(4);
  });

  it("a quote tag with one of its dollar signs eaten (the defect of 2026-12-06, in its exact shape)", () => {
    const good = "select plan(1);\nselect throws_ok($$select pg_temp.allow('a', 1)$$,\n  'P0001', 'x', 'the file parses');\n";
    expect(rules(good, "pgtap")).toEqual([]);
    expect(rules(good.replace(")$$,", () => ")$,"), "pgtap")).toContain("unbalanced_dollar_quote"); // the opened quote never closes
    expect(rules(good.replace("($$select", () => "($select"), "pgtap").length).toBeGreaterThan(0);
    expect(rules(good.replace("($$select", () => "($select").replace(")$$,", () => ")$,"), "pgtap")).toContain("stray_dollar");
    // The same damage inside a function body is found too.
    expect(rules("begin;\ncreate function f() returns int language sql as $$ select 1 $ ; $$;\ncommit;\n", "migration")).toContain("stray_dollar");
  });

  it("a dollar sign that is legal is not flagged: a parameter, a name, a string, a comment, a tagged quote", () => {
    const sql = [
      "begin;",
      "create function f(int) returns int language sql as 'select $1';",
      "create function g(int) returns text language sql as $tag$ select '$2a$10$x' || $1::text -- costs $5\n$tag$;",
      "comment on function f(int) is 'price $ 5 and $$';",
      "/* a $ in a comment */ select a$b from t;",
      "commit;",
    ].join("\n");
    expect(rules(sql, "migration")).toEqual([]);
  });

  it("two identical create statements", () => {
    expect(rules("begin;\ncreate table t (a int);\ncreate table t (a int);\ncommit;\n", "migration")).toContain("duplicate_create");
  });

  it("a pgTAP plan that is not the number of assertions, and no plan or two", () => {
    const tap = "begin;\nselect plan(2);\nselect ok(true, 'a');\nselect is(1, 1, 'b');\nselect * from finish();\nrollback;\n";
    expect(rules(tap, "pgtap")).toEqual([]);
    expect(rules(tap.replace("plan(2)", "plan(3)"), "pgtap")).toContain("plan_mismatch");
    expect(rules(tap.replace("select is(1, 1, 'b');", ""), "pgtap")).toContain("plan_mismatch");
    expect(rules(tap.replace("select plan(2);", ""), "pgtap")).toContain("plan_count");
    expect(rules(tap.replace("select plan(2);", "select plan(2);\nselect plan(2);"), "pgtap")).toContain("plan_count");
    // A setup call that merely looks like an assertion's neighbour is not counted.
    expect(rules(tap.replace("select ok(true, 'a');", "select ok(true, 'a');\nselect set_config('k', 'v', true);"), "pgtap")).toEqual([]);
  });

  it("a legacy migration with no transaction wrapper is accepted, one that asks for it is not", () => {
    expect(rules("create table t (a int);\n", "migration")).toEqual([]);
    expect(checkSql("create table t (a int);\n", "migration", { requireTransaction: true }).map((p) => p.rule)).toContain("begin_count");
  });
});
