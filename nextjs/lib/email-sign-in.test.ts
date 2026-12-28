import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EMAIL_SIGN_IN_ENV,
  emailSignInFailure,
  emailSignInOffered,
  emailSignInSentSentence,
} from "./email-sign-in";

describe("the email sign-in switch", () => {
  it("is closed on an unset, blank or misspelled value", () => {
    for (const env of [
      {},
      { [EMAIL_SIGN_IN_ENV]: "" },
      { [EMAIL_SIGN_IN_ENV]: "   " },
      { [EMAIL_SIGN_IN_ENV]: "true" },
      { [EMAIL_SIGN_IN_ENV]: "1" },
      { [EMAIL_SIGN_IN_ENV]: "yes" },
      { [EMAIL_SIGN_IN_ENV]: "off" },
      { [EMAIL_SIGN_IN_ENV]: "onn" },
    ]) expect(emailSignInOffered(env), JSON.stringify(env)).toBe(false);
  });

  it("opens on the literal on, whatever the case or surrounding space", () => {
    for (const value of ["on", "ON", " On "]) {
      expect(emailSignInOffered({ [EMAIL_SIGN_IN_ENV]: value })).toBe(true);
    }
  });

  it("reports a deployment's own answer, not the process default", () => {
    // The page passes its env explicitly; a reader of this module must not be able to open the
    // control by setting a variable this process happens to hold. Both answers come from the map.
    expect(emailSignInOffered({ [EMAIL_SIGN_IN_ENV]: "on" })).toBe(true);
    expect(emailSignInOffered({ [EMAIL_SIGN_IN_ENV]: "off" })).toBe(false);
  });
});

describe("what the reader is told", () => {
  it("asks a rate-limited reader to wait rather than showing the provider's sentence", () => {
    for (const message of [
      "Email rate limit exceeded",
      "For security purposes, you can only request this after 42 seconds.",
      "Too many requests",
    ]) {
      const copy = emailSignInFailure(message);
      expect(copy).toContain("Wait a minute");
      expect(copy).not.toBe(message);
    }
  });

  it("asks for a corrected address when the address itself is refused", () => {
    expect(emailSignInFailure("Unable to validate email address: invalid format")).toContain("not a valid email address");
  });

  it("offers the other door for anything it cannot name", () => {
    expect(emailSignInFailure("Unexpected failure")).toContain("continue with Google");
  });

  it("names the address that was sent to, and claims only what an OTP link does", () => {
    const copy = emailSignInSentSentence("reader@example.com");
    expect(copy).toContain("reader@example.com");
    expect(copy).toContain("works once");
    expect(copy).not.toMatch(/expire|minute|hour/i);
  });
});

describe("the sign-in note names only what the page shows", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../app/login/login-client.tsx"), "utf8").replace(/\r\n/g, "\n");

  it("derives one visibility flag for the email control and for the note that names it", () => {
    expect(source).toContain('const emailSignInVisible = emailSignIn && authState === "ready";');
    expect(source).toContain("{emailSignInVisible ? (");
    expect(source).toContain('{emailSignInVisible ? "Google or an email link." : "Continue with Google."}');
  });

  it("never reads the raw server flag for the note, which would promise an email form before one is drawn", () => {
    expect(source).not.toMatch(/\{emailSignIn \?/);
    expect(source).not.toContain("Google sign-in.");
  });
});

describe("a new reader learns before using the email link that it starts no free evaluation", () => {
  const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8").replace(/\r\n/g, "\n");
  const source = read("../app/login/login-client.tsx");

  it("says so above both sign-in buttons, only while account creation is open, and ties it to the field", () => {
    const form = source.slice(source.indexOf('className="auth-email"'), source.indexOf("</form>"));
    expect(source).toMatch(/\{selfService && emailSignInVisible \? \(\s*<p className="notice static" id="signin-email-trial-note">/);
    expect(source).toContain("Google account required for the free {TRIAL_ALLOWANCE.days}-day evaluation.");
    expect(source).toContain("It is for invited members and workspaces that already exist.");
    expect(source.indexOf('id="signin-email-trial-note"')).toBeLessThan(source.indexOf('className="auth-actions"'));
    expect(form).toContain('aria-describedby={[selfService ? "signin-email-trial-note" : null,');
  });

  it("does not call the two doors the same while the email control is showing", () => {
    expect(source).toMatch(/\{selfService \? \(emailSignInVisible\s*\? "New here\? Use Continue with Google\./);
  });

  it("matches the server, which still refuses a free evaluation to any other provider", () => {
    expect(read("./self-service-trial.ts"))
      .toContain('if (provider !== "google") return { ok: false, code: "GOOGLE_SIGN_IN_REQUIRED", status: 403 };');
  });
});
