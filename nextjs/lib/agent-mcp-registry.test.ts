import { describe, expect, it } from "vitest";

import { agentToolFor, missingToolScope } from "@/lib/agent-mcp-registry";
import { AGENT_WORKFLOW_V36_TOOLS_FLAG } from "@/lib/agent-mcp-tools-workflow-v36";

/* The route authorizes before a flag-gated tool is resolved, so the tool's own scope is checked against the credential's afterwards. */

const WORKSPACE = "pilot-969dc192daa24119";
const FLAGS = { [AGENT_WORKFLOW_V36_TOOLS_FLAG]: "true" };
const flagged = (name: string) => agentToolFor(name, WORKSPACE, FLAGS);

describe("missingToolScope", () => {
  it("names agent:propose for a flag-gated propose tool when the credential holds only agent:read", () => {
    for (const name of ["preflight_compile", "request_compile", "ask_ontology_question"]) {
      expect(flagged(name)?.scope).toBe("agent:propose");
      expect(missingToolScope(["agent:read"], flagged(name))).toBe("agent:propose");
    }
  });

  it("is null when the credential holds the tool's scope, and for a read tool or no tool", () => {
    expect(missingToolScope(["agent:read", "agent:propose"], flagged("request_compile"))).toBeNull();
    expect(missingToolScope(["agent:read"], flagged("list_ontology_questions"))).toBeNull();
    expect(missingToolScope(["agent:read"], null)).toBeNull();
  });
});
