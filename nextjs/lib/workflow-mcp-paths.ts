/** Paths a first-party page of the Workflow Control MCP talks to. Constants only (no Node import), so a client page can use them. */
export const WORKFLOW_AUTHORIZE_PATH = "/api/mcp-workflow/oauth/authorize";
export const WORKFLOW_APPROVAL_PATH = "/api/approvals/workflow";
/** The screen a person opens to approve. The plan id goes in the fragment (`#plan=`), which no server receives or logs. */
export const WORKFLOW_APPROVAL_PAGE_PATH = "/approvals/workflow";
