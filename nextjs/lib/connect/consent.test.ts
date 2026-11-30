import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BRIDGE_LOGIN_CONSENT,
  CONNECT_CONSENT_TEXT_VERSION,
  CONTRIBUTION_CONSENT,
  CONTRIBUTION_TRAINING_BOX_DEFAULT,
  ROUTE_CONSENT,
  SHARE_WITH_AGENT_CONSENT,
  allConnectConsentSentences,
} from "./consent";

/*
  WO-CN-00, tier A. The sentences are the contract: this file holds every one as an exact string. Changing a
  sentence means editing this file in the same commit, which is the review gate. The second half refuses what
  must never appear in them: a digit, a plan name, a token, and the words that frame the cloud route as lesser.
*/

describe("fixed wording", () => {
  it("bridge login", () => {
    expect({ ...BRIDGE_LOGIN_CONSENT, device: BRIDGE_LOGIN_CONSENT.device("Desk Laptop") }).toEqual({
      device: "“Desk Laptop” is asking to connect to your TAVONEL account.",
      canDo:
        "Once connected, the TAVONEL Bridge on that computer can look at the folders you add to it, sort the files it finds, and prepare a plan for you to review.",
      cannotDo: "It cannot add a folder by itself, send any file before you approve a plan, or change anything in your Worlds.",
      agentSees: "The AI assistant you use with the Bridge sees only counts and totals unless you allow more.",
      limits:
        "You set how many files, how much data and how much processing this computer may use, and until when. TAVONEL enforces those limits, not the Bridge.",
      disconnect: "You can disconnect this computer at any time from your workspace, and it stops working at once.",
    });
  });

  it("per-route consent", () => {
    expect(ROUTE_CONSENT).toEqual({
      cloud_native: {
        heading: "Send these files to TAVONEL",
        what: "These files are sent to TAVONEL and compiled there, and the result is checked before it can become your active World.",
        when: "Nothing is sent until you approve the plan.",
      },
      cloud_ocr: {
        heading: "Send these scanned files to TAVONEL",
        what: "These scans and image-only files are sent to TAVONEL, read with TAVONEL's text recognition, and then compiled.",
        when: "Nothing is sent until you approve the plan, and the plan shows the pages and credits this uses first.",
      },
      local_native: {
        heading: "Keep these files on this computer",
        what: "These files stay on this computer. The World is built here, and TAVONEL receives no content from them.",
        later: "You can choose the TAVONEL cloud route for any of them later; the World you built here stays as it is.",
      },
      local_only: {
        heading: "Nothing leaves this computer",
        what: "Only the files this computer can read and build itself are processed, and no file content is sent anywhere.",
        skipped:
          "Some files are listed as skipped because reading them needs the TAVONEL cloud route. The plan names each one and says why.",
        offer:
          "For any of those files you can choose the cloud route. That moves only the files you pick, and it asks for your agreement first.",
      },
      moveToCloud: {
        heading: "Use the TAVONEL cloud route for these files",
        what: "Only the files you picked are sent to TAVONEL, after you approve the plan. Your other files stay as they are.",
      },
      approve: {
        sends: "Approving sends the selected files on the routes you agreed to, and uses the pages and credits the plan shows.",
        stays: "Files on the local route stay on this computer and use no credits.",
        limits: "TAVONEL will not go beyond the limits you set for this computer.",
        stop: "You can pause or cancel the rest at any time. Files already processed stay processed.",
        person: "Only you can approve a plan, in your signed-in workspace. The assistant cannot.",
      },
    });
  });

  it("share with the assistant: aggregates, names and excerpts are three separate sentences", () => {
    expect(SHARE_WITH_AGENT_CONSENT).toEqual({
      aggregates:
        "Your AI assistant sees counts and totals only: how many files of each kind, how much data, and what it would use. It does not see file names or text.",
      names:
        "Your AI assistant also sees the names of the files you selected. Your AI provider receives those names as part of the conversation.",
      redacted_content:
        "Your AI assistant can also read a short excerpt of one file at a time, with secrets and identity numbers masked on this computer first. Your AI provider receives each excerpt as part of the conversation.",
      change: "You can change this here at any time. The change applies to what the assistant sees next.",
    });
  });

  it("contribution: private and catalog publication are different texts, and the training box starts unticked", () => {
    expect(CONTRIBUTION_CONSENT).toEqual({
      private: {
        heading: "Add this World to your own workspace",
        what: "This copies the World into your TAVONEL workspace, where it is private to you.",
        reuse: "TAVONEL does not list it, share it, reuse it for anyone else, or use it to train or test any model.",
        label: "It is marked as imported and not checked by TAVONEL until it is compiled again here.",
        delete: "You can ask for it to be deleted at any time.",
      },
      catalog: {
        heading: "Publish this World in the TAVONEL catalog",
        grant: "You give TAVONEL a non-exclusive, worldwide licence to display this World and distribute it to buyers.",
        covers: "The licence covers the World package. It does not include your original files unless you add them.",
        withdraw:
          "You can withdraw the World. Withdrawing stops future sales; people who already have it keep what they have.",
        rights: "You confirm that you have the right to license everything in it and that it holds no one else's private information.",
        review: "TAVONEL reviews every listing and can remove one if its rights are in doubt.",
        noTraining: "TAVONEL does not train or test models on it unless you tick the separate box below.",
        trainingBox: "Also allow TAVONEL to use this World to train or test models.",
      },
    });
    expect(CONTRIBUTION_TRAINING_BOX_DEFAULT).toBe(false);
  });

  it("the text version is named, so a record says which wording the person saw", () => {
    expect(CONNECT_CONSENT_TEXT_VERSION).toBe("connect-consent-v1");
  });
});

describe("what no sentence may contain", () => {
  const sentences = allConnectConsentSentences();

  it("covers every string in the module", () => {
    expect(sentences.length).toBeGreaterThanOrEqual(30);
    expect(new Set(sentences).size).toBe(sentences.length);
  });

  it("has no digit, so no figure can be typed into consent copy", () => {
    for (const sentence of sentences) expect(sentence, sentence).not.toMatch(/\d/);
  });

  it("names no plan, tier or price", () => {
    for (const sentence of sentences) {
      expect(sentence, sentence).not.toMatch(/\b(free|trial|personal|developer|team|business|enterprise|pro|max|starter|plus)\b/i);
      expect(sentence, sentence).not.toMatch(/[$€£₩]|\bUSD\b|\bKRW\b/);
    }
  });

  it("holds no token, prefix or key-like string", () => {
    for (const sentence of sentences) {
      expect(sentence, sentence).not.toMatch(/tvnl_|\bsk-|bearer|ghp_|eyJ/i);
      expect(sentence, sentence).not.toMatch(/[A-Za-z0-9_-]{24,}/);
    }
  });

  it("never frames the cloud route as lesser, or the local route as the weaker choice", () => {
    for (const sentence of sentences) {
      expect(sentence, sentence).not.toMatch(/downgrad|degrad|inferior|lesser|worse|fallback|only works|limited|unsupported|sorry|unfortunately/i);
    }
  });

  it("promises nothing the legal or evidence rules reserve", () => {
    for (const sentence of sentences) {
      expect(sentence, sentence).not.toMatch(/legally|cleared|certified|pen-?tested|guarantee|100%|secure|safe from/i);
    }
  });

  it("every sentence starts upper-case or with the quoted device name, and every non-heading ends with a full stop", () => {
    const headings = new Set<string>([
      ROUTE_CONSENT.cloud_native.heading,
      ROUTE_CONSENT.cloud_ocr.heading,
      ROUTE_CONSENT.local_native.heading,
      ROUTE_CONSENT.local_only.heading,
      ROUTE_CONSENT.moveToCloud.heading,
      CONTRIBUTION_CONSENT.private.heading,
      CONTRIBUTION_CONSENT.catalog.heading,
    ]);
    for (const sentence of sentences) {
      expect(sentence, sentence).toMatch(/^[“A-Z]/);
      if (!headings.has(sentence)) expect(sentence.endsWith("."), sentence).toBe(true);
    }
  });

  it("the device label is a quoted slot and nothing else varies", () => {
    expect(BRIDGE_LOGIN_CONSENT.device("A")).toBe("“A” is asking to connect to your TAVONEL account.");
    for (const group of [ROUTE_CONSENT, SHARE_WITH_AGENT_CONSENT, CONTRIBUTION_CONSENT]) {
      expect(JSON.stringify(group)).not.toContain("${");
    }
  });
});

describe("source", () => {
  const source = readFileSync(new URL("./consent.ts", import.meta.url), "utf8");

  it("imports nothing", () => {
    expect(source).not.toMatch(/^\s*import\s|require\(|from\s+["']/m);
  });
});
