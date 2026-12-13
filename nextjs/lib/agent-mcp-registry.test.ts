import { describe, expect, it } from "vitest";

import { agentToolFor, agentToolsFor, missingToolScope } from "@/lib/agent-mcp-registry";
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

describe("general availability activation", () => {
  /* Every flag on and both cohorts at `all`: a workspace nobody listed by hand gets the whole
     table, and no tool in it decides, activates or deletes (the human gate is unchanged). */
  const GA = {
    TAVONEL_CONNECT_AGENT_TOOLS_ENABLED: "true",
    TAVONEL_CONNECT_BRIDGE_ENABLED: "true",
    TAVONEL_CONNECT_PLAN_ENABLED: "true",
    TAVONEL_CONNECT_COHORT: "all",
    TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED: "true",
    [AGENT_WORKFLOW_V36_TOOLS_FLAG]: "true",
  };

  it("serves base, connect, workflow and v36 tools to an unlisted workspace", () => {
    const names = agentToolsFor("pilot-unlisted1", GA).map((tool) => tool.name);
    expect(names).toHaveLength(30);
    for (const name of ["list_documents", "propose_compile", "get_connect_status", "get_upload_instructions", "request_activation", "ask_ontology_question"]) {
      expect(names, name).toContain(name);
    }
    for (const name of ["activate", "decide_proposal", "delete_document", "upload"]) expect(names).not.toContain(name);
  });

  it("serves only the base nine when the added flags are off, cohort or not", () => {
    expect(agentToolsFor("pilot-unlisted1", { TAVONEL_CONNECT_COHORT: "all" })).toHaveLength(9);
  });
});
