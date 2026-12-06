/*
  A cheap local gate for SQL files (WO-CN-05 review r1). No postgres runs on the local PC, so nothing parsed a migration before the hosted
  run, and a heredoc that ate `$'` and pasted a tail four times went unseen. This reads a file the way a lexer would (line and block
  comments, single-quoted strings, dollar quotes) and refuses the defects that make a file unappliable or doubled:
  - an unterminated string, block comment or dollar quote, and a dollar quote closed by a different tag;
  - a stray dollar sign: one that is not part of a quote tag, a $1 parameter or a name (a quote tag with one of its two dollar signs eaten);
  - a transaction wrapper that is not exactly one top-level `begin;` first and one `commit;` last, nothing after it;
  - two top-level `create` statements with identical text (a pasted tail);
  - in a pgTAP file, `plan(N)` that is not the number of assertion calls at the top level.
  It is a lexer, not a parser: it does not know SQL grammar and counts only what it can name. ponytail: a pgTAP assertion written inside a
  DO block or a loop is not counted, so such a file reports a mismatch and the author lists the count explicitly or moves it to the top level.
*/

export type SqlKind = "migration" | "draft" | "pgtap";
export type SqlProblem = { rule: string; detail: string };

type Statement = { text: string; line: number };

/** Lex one file into its top-level statements (comments removed, strings and dollar bodies kept verbatim). */
export function lexStatements(sql: string): { statements: Statement[]; problems: SqlProblem[] } {
  const problems: SqlProblem[] = [];
  const statements: Statement[] = [];
  let current = "";
  let startLine = 1;
  let line = 1;
  let i = 0;
  const push = () => {
    const text = current.replace(/\s+/g, " ").trim();
    if (text) statements.push({ text, line: startLine });
    current = "";
  };
  const advance = (chunk: string) => {
    for (const ch of chunk) if (ch === "\n") line += 1;
  };
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (!current.trim()) startLine = line;
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) { problems.push({ rule: "unterminated_comment", detail: `block comment opened at line ${line} is never closed` }); break; }
      advance(sql.slice(i, end + 2));
      i = end + 2;
      current += " ";
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      for (;;) {
        const q = sql.indexOf("'", j);
        if (q === -1) { problems.push({ rule: "unterminated_string", detail: `string opened at line ${line} is never closed` }); return { statements, problems }; }
        if (sql[q + 1] === "'") { j = q + 2; continue; }
        j = q + 1;
        break;
      }
      const chunk = sql.slice(i, j);
      current += chunk;
      advance(chunk);
      i = j;
      continue;
    }
    if (ch === "$") {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 80));
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        if (close === -1) { problems.push({ rule: "unbalanced_dollar_quote", detail: `${tag[0]} opened at line ${line} is never closed` }); return { statements, problems }; }
        // A body is SQL or plpgsql too: its own strings and comments must balance (a cut string inside a function body is the commonest damage).
        for (const inner of lexStatements(sql.slice(i + tag[0].length, close)).problems) problems.push({ rule: inner.rule, detail: `inside the ${tag[0]} body at line ${line}: ${inner.detail}` });
        const chunk = sql.slice(i, close + tag[0].length);
        current += chunk;
        advance(chunk);
        i = close + tag[0].length;
        continue;
      }
    }
    if (ch === "$") {
      // Reached only when no dollar-quote tag opened here. A dollar sign outside a string and a comment is legal as a parameter ($1) or inside an
      // identifier (a$b); anything else is damage: a quote tag with one of its two dollar signs eaten (the 2026-12-06 defect shape).
      const before = sql[i - 1] ?? "";
      if (!/^[0-9]/.test(sql.slice(i + 1, i + 2)) && !/[A-Za-z0-9_]/.test(before)) {
        problems.push({ rule: "stray_dollar", detail: `a lone dollar sign at line ${line} is neither a quote tag, a parameter nor part of a name` });
      }
    }
    if (ch === ";") {
      current += ";";
      push();
      i += 1;
      continue;
    }
    if (ch === "\n") line += 1;
    current += ch;
    i += 1;
  }
  if (current.trim()) statements.push({ text: current.replace(/\s+/g, " ").trim(), line: startLine });
  return { statements, problems };
}

const ASSERTION = /^select (?:\* from )?(?:ok|is|isnt|like|unlike|matches|doesnt_match|alike|unalike|cmp_ok|isa_ok|pass|fail|can|cannot|fk_ok|is_empty|isnt_empty|lives_ok|throws_\w+|performs_\w+|results_\w+|set_(?:eq|ne|has|hasnt|isnt)|bag_\w+|row_eq|has_\w+|hasnt_\w+|col_\w+|index_is_\w+|volatility_is|function_returns|trigger_is|check_test|\w+_privs_are|\w+_owner_is|\w+_are|is_\w+|isnt_\w+|pg_temp\.(?:ok|is|isnt|like|lives_ok|throws_ok)\w*)\s*\(/i;
const PLAN = /^select plan\((\d+)\);?$/i;

export function checkSql(sql: string, kind: SqlKind, options: { requireTransaction?: boolean } = {}): SqlProblem[] {
  const { statements, problems } = lexStatements(sql);
  if (problems.length) return problems;
  const out: SqlProblem[] = [];
  const words = statements.map((s) => s.text.toLowerCase());
  const begins = words.map((w, n) => [w, n] as const).filter(([w]) => /^begin(?: transaction)?;?$/.test(w)).map(([, n]) => n);
  const commits = words.map((w, n) => [w, n] as const).filter(([w]) => /^commit;?$/.test(w)).map(([, n]) => n);
  if (kind === "migration") {
    const wrapped = begins.length > 0 || commits.length > 0 || options.requireTransaction === true;
    if (wrapped) {
      if (begins.length !== 1) out.push({ rule: "begin_count", detail: `${begins.length} top-level begin statements, expected exactly 1` });
      if (commits.length !== 1) out.push({ rule: "commit_count", detail: `${commits.length} top-level commit statements, expected exactly 1` });
      if (begins.length === 1 && begins[0] !== 0) out.push({ rule: "begin_not_first", detail: `begin is statement ${begins[0]! + 1}, not the first` });
      if (commits.length >= 1 && commits[commits.length - 1] !== statements.length - 1) {
        out.push({ rule: "after_commit", detail: `${statements.length - 1 - commits[commits.length - 1]!} statement(s) follow the last commit, from line ${statements[commits[commits.length - 1]! + 1]?.line ?? "?"}` });
      }
    }
  }
  const seen = new Map<string, number>();
  for (const s of statements) {
    if (!/^create\b/i.test(s.text)) continue;
    const first = seen.get(s.text);
    if (first !== undefined) out.push({ rule: "duplicate_create", detail: `the statement at line ${s.line} repeats the one at line ${first}: ${s.text.slice(0, 80)}` });
    else seen.set(s.text, s.line);
  }
  if (kind === "pgtap") {
    const plans = statements.map((s) => PLAN.exec(s.text)).filter((m): m is RegExpExecArray => m !== null);
    if (plans.length !== 1) out.push({ rule: "plan_count", detail: `${plans.length} plan(...) statements, expected exactly 1` });
    else {
      const asserted = statements.filter((s) => ASSERTION.test(s.text)).length;
      if (asserted !== Number(plans[0]![1])) out.push({ rule: "plan_mismatch", detail: `plan(${plans[0]![1]}) but ${asserted} assertion call(s) at the top level` });
    }
  }
  return out;
}
