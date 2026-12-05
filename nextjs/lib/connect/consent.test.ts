import { readFileSync } from "node:fs";
import { CONSENT_FACTS, OPEN_FACTS } from "./consent-facts";
import { describe, expect, it } from "vitest";
import {
  BRIDGE_LOGIN_CONSENT,
  CONNECT_CONSENT_TEXT_VERSION,
  CONTRIBUTION_CONSENT,
  CONSENT_LEARN_MORE,
  CONTRIBUTION_TRAINING_BOX_DEFAULT,
  QUOTE_CONSENT,
  ROUTE_CONSENT,
  SHARE_WITH_AGENT_CONSENT,
  allConnectConsentSentences,
  connectConsentEntries,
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

  it("the quote step says exactly what it sends: a description of each file under a neutral name, no content", () => {
    expect(QUOTE_CONSENT).toEqual({
      sends:
        "To price a plan, the Bridge first sends TAVONEL a description of each file: a neutral name that keeps only the file extension, its type, size, a fingerprint of its contents, and a page count or estimate.",
      names: "Real file names are sent only after you approve the plan, and only if you chose to share names.",
      noContent: "A quote sends no file content. File contents are sent only after you approve the plan.",
      advisory: "A quote reserves nothing and charges nothing.",
    });
  });

  it("per-route consent", () => {
    expect(ROUTE_CONSENT).toEqual({
      cloud_native: {
        heading: "Send these files to TAVONEL",
        what: "These files are sent to TAVONEL as file contents and compiled there, and you review the result before it becomes your active World.",
        when: "File contents are sent only after you approve the plan.",
      },
      cloud_ocr: {
        heading: "Send these scanned files to TAVONEL",
        what: "These scans and image-only files are sent to TAVONEL as file contents, read by text recognition that runs on GPU servers RunPod operates for TAVONEL, and then compiled.",
        when: "File contents are sent only after you approve the plan, and the plan shows the pages and credits this uses first.",
      },
      cloud: {
        stored: "File contents are stored with Cloudflare and checked on Google Cloud servers in Seoul before anything reads them.",
        search:
          "TAVONEL's search models, which also run on RunPod GPU servers, read passages of your compiled documents and the questions you ask.",
        region: "TAVONEL does not fix the region of the RunPod servers, so that processing may happen outside Korea.",
        kept: "TAVONEL keeps your files until you delete the source or your workspace, or until a legal duty requires otherwise.",
        protected: "Stored files are write-once and protected from removal for a set period after they are created, so a deletion is not instant.",
        delete:
          "To delete a source, a workspace owner or administrator requests its deletion in the workspace; removal then follows the schedule in the processing addendum.",
        training: "TAVONEL does not use your document contents to train shared models.",
        providers: "The full list of providers, what each receives and where, is published at tavonel.com/subprocessors.",
      },
      local_native: {
        heading: "Keep these files on this computer",
        what: "These files stay on this computer. The World is built here, and the Bridge sends none of their content to TAVONEL.",
        later: "You can choose the TAVONEL cloud route for any of them later; the World you built here stays as it is.",
      },
      local_only: {
        heading: "Build without uploading",
        what: "The Bridge does not upload any file from this computer. Only the files this computer can read and build itself are processed.",
        aiApp: "Your AI app may still send what it reads, such as the counts or file names you allowed it to see, to its own provider.",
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
        "Your AI assistant can also read a short excerpt of one file at a time. Text that looks like passwords or keys, and identity numbers, is masked on this computer first, on a best-effort basis, so some can be missed. Your AI provider receives each excerpt as part of the conversation.",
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
    expect(CONNECT_CONSENT_TEXT_VERSION).toBe("connect-consent-v4");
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

describe("untruth guard: every sentence is bound to the fact it relies on", () => {
  const repoRoot = new URL("../../../", import.meta.url);
  const entries = connectConsentEntries();

  it("a sentence with no binding fails", () => {
    const unbound = entries.filter(([path]) => !(CONSENT_FACTS[path]?.length));
    expect(unbound.map(([path]) => path)).toEqual([]);
  });

  it("a binding for a sentence that does not exist fails", () => {
    const known = new Set(entries.map(([path]) => path));
    expect(Object.keys(CONSENT_FACTS).filter((path) => !known.has(path))).toEqual([]);
  });

  it("every binding's cited line still says what the sentence relies on", () => {
    for (const [path, bindings] of Object.entries(CONSENT_FACTS)) {
      for (const binding of bindings) {
        const lines = readFileSync(new URL(binding.file, repoRoot), "utf8").split(/\r?\n/);
        expect(lines[binding.line - 1] ?? "", `${path} -> ${binding.file}:${binding.line}`).toContain(binding.contains);
      }
    }
  });

  it("a sentence about the cloud route rests on a built fact, never only on a decision", () => {
    for (const [path] of entries.filter(([key]) => key.startsWith("ROUTE_CONSENT.cloud.") || key.startsWith("QUOTE_CONSENT.sends"))) {
      expect(CONSENT_FACTS[path]!.some((binding) => binding.kind === "built"), path).toBe(true);
    }
  });

  it("no sentence claims absolute silence: the quote sends a description and the AI app has its own provider", () => {
    for (const [path, sentence] of entries) {
      expect(sentence, path).not.toMatch(/nothing (is sent|leaves)|never leaves|no data (is sent|leaves)/i);
    }
  });

  it("no region is named for RunPod, and no retention figure is typed", () => {
    expect(ROUTE_CONSENT.cloud.region).not.toMatch(/Seoul|Korea only|in Korea\b/);
    expect(ROUTE_CONSENT.cloud.protected).not.toMatch(/\d/);
  });
});

describe("open facts and where to read more", () => {
  const known = new Set(connectConsentEntries().map(([path]) => path));

  it("the facts the text cannot yet rest on are listed and pinned, so they cannot be forgotten", () => {
    expect(OPEN_FACTS.map((fact) => fact.id)).toEqual([
      "cloud-native-compile-location",
      "bridge-quote-sends-neutral-names",
      "stored-document-name-when-names-not-shared",
    ]);
    for (const fact of OPEN_FACTS) {
      expect(fact.question.length, fact.id).toBeGreaterThan(40);
      expect(fact.owner.length, fact.id).toBeGreaterThan(3);
      expect(fact.affects.length, fact.id).toBeGreaterThan(0);
      for (const path of fact.affects) expect(known.has(path), `${fact.id} -> ${path}`).toBe(true);
    }
  });

  it("every cloud sentence links the page that holds its detail, and no link is a figure", () => {
    for (const [path] of connectConsentEntries().filter(([key]) => key.startsWith("ROUTE_CONSENT.cloud."))) {
      expect(CONSENT_LEARN_MORE[path]?.length ?? 0, path).toBeGreaterThan(0);
    }
    for (const [path, links] of Object.entries(CONSENT_LEARN_MORE)) {
      expect(known.has(path), path).toBe(true);
      for (const link of links) expect(link.label, path).not.toMatch(/\d/);
    }
  });

  it("every link resolves to a page or a policy file in the repository", () => {
    const repoRoot = new URL("../../../", import.meta.url);
    const files: Record<string, string> = {
      "/subprocessors": "nextjs/app/subprocessors/page.tsx",
      "/privacy": "nextjs/app/privacy/page.tsx",
    };
    for (const links of Object.values(CONSENT_LEARN_MORE)) {
      for (const link of links) {
        const file = files[link.href] ?? `nextjs/public${link.href}`;
        expect(() => readFileSync(new URL(file, repoRoot), "utf8"), link.href).not.toThrow();
      }
    }
  });
});

describe("source", () => {
  const source = readFileSync(new URL("./consent.ts", import.meta.url), "utf8");

  it("imports nothing", () => {
    expect(source).not.toMatch(/^\s*import\s|require\(|from\s+["']/m);
  });
});
