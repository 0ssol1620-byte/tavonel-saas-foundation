import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { compileCollectionCandidate, validateCollectionOcrInput } from "../lib/collection-compiler";
const rawInputs: unknown[] = JSON.parse(
  readFileSync(new URL("../lib/explore-sample.w4.inputs.json", import.meta.url), "utf8"),
);

test("the actual sample package remains readable and keyboard usable at narrow widths and zoom", async ({ browser, page }) => {
  test.skip(test.info().project.name !== "1440" || page.viewportSize()?.width !== 1440, "Run the internal viewport matrix only in project1440.");
  // Six sequential browser contexts, each with its own scroll and capture checks, outrun the 30s default.
  // Measured on CI: a passing run takes about 78s and a failing one hits the old 90s limit (runs 48978375899, 49009413410),
  // so 90s left no headroom. Playwright then reports the killed context's unfinished trace zip as
  // "End of central directory record signature not found"; that message is the timeout's aftermath, not a package defect.
  test.setTimeout(240_000);
  const inputs = rawInputs.map(input => {
    const validated = validateCollectionOcrInput(input);
    if (!validated) throw new Error("public_package_browser_input_invalid");
    return validated;
  });
  const canonicalFile = compileCollectionCandidate(inputs).package.files.find(file => file.path === "canonical/model.json");
  if (!canonicalFile) throw new Error("public_package_browser_canonical_missing");
  const prefixEnd = canonicalFile.content.lastIndexOf("\n", 2048 - 1) + 1;
  const expectedPrefix = canonicalFile.content.slice(0, prefixEnd);
  const profiles = [320, 360, 390, 768, 1440].map(width => ({ width, height: 844, deviceScaleFactor: 1, name: `${width}px` }));
  profiles.push({ width: 720, height: 450, deviceScaleFactor: 2, name: "1440px-at-200-percent" });
  for (const profile of profiles) {
    const context = await browser.newContext({ viewport: { width: profile.width, height: profile.height }, deviceScaleFactor: profile.deviceScaleFactor });
    const proofPage = await context.newPage();
    try {
      await proofPage.goto("/world"); // V34 (D33 1.1): /product/compiled-world answers 308 to /world.
      // Release 2: the consent card appears after a 200px scroll (or 8 s), not on the first paint.
      await proofPage.evaluate(() => window.scrollTo(0, 300));
      const consent = proofPage.getByRole("region", { name: "Optional analytics", exact: true });
      await expect(consent).toBeVisible();
      await consent.getByRole("button", { name: "No thanks", exact: true }).click();
      await expect(consent).toBeHidden();
      await proofPage.evaluate(() => window.scrollTo(0, 0));
      const proof = proofPage.locator("#public-package-proof");
      await expect(proof.getByRole("heading", { name: "One World. Files you can inspect." })).toBeVisible();
      // The panel is a translucent glass layer on the deep page, so its own background-color is not the colour the heading
      // sits on: composite it over every ancestor layer down to the first opaque one, then measure the contrast on that.
      const headingContrast = await proof.evaluate(element => {
        const heading = element.querySelector<HTMLElement>("#public-package-proof-title")!;
        type Rgba = [number, number, number, number];
        const parse = (color: string): Rgba => {
          const values = color.match(/^rgba?\((.+)\)$/)?.[1].split(/[,\s/]+/).filter(Boolean).map(Number);
          if (!values || values.length < 3 || values.some(value => !Number.isFinite(value))) throw new Error("package_heading_color_not_rgb: " + color);
          return [values[0], values[1], values[2], values.length === 4 ? values[3] : 1];
        };
        const over = (top: Rgba, below: Rgba): Rgba => {
          const alpha = top[3] + below[3] * (1 - top[3]);
          const mix = (index: number) => alpha === 0 ? 0 : (top[index] * top[3] + below[index] * below[3] * (1 - top[3])) / alpha;
          return [mix(0), mix(1), mix(2), alpha];
        };
        const layers: Rgba[] = [];
        for (let node: Element | null = element; node; node = node.parentElement) {
          const layer = parse(getComputedStyle(node).backgroundColor);
          if (layer[3] > 0) layers.push(layer);
          if (layer[3] === 1) break;
        }
        // The canvas behind the root is white when no ancestor paints an opaque colour.
        let background: Rgba = layers.length && layers[layers.length - 1][3] === 1 ? layers.pop()! : [255, 255, 255, 1];
        while (layers.length) background = over(layers.pop()!, background);
        const foregroundColor = getComputedStyle(heading).color;
        const foreground = over(parse(foregroundColor), background);
        if (foreground[3] !== 1 || background[3] !== 1) throw new Error("package_heading_color_not_opaque_rgb: " + foregroundColor);
        const luminance = (color: Rgba) => {
          const linear = color.slice(0, 3).map(value => {
            const channel = value / 255;
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          });
          return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
        };
        const text = luminance(foreground), panel = luminance(background);
        const css = (color: Rgba) => "rgb(" + color.slice(0, 3).map(value => Math.round(value)).join(", ") + ")";
        return { foreground: css(foreground), background: css(background), ratio: (Math.max(text, panel) + 0.05) / (Math.min(text, panel) + 0.05) };
      });
      expect(headingContrast.ratio, profile.name + ": " + headingContrast.foreground + " on " + headingContrast.background)
        .toBeGreaterThanOrEqual(4.5);
      await expect(proof).toContainText("candidate · not activated");
      await expect(proof).toContainText("external signer required");
      const groups = proof.locator('details:has([data-package-file])');
      expect(await groups.count()).toBeGreaterThan(0);
      const canonical = groups.filter({ has: proofPage.locator('[data-package-file="canonical/model.json"]') });
      await expect(canonical).toHaveAttribute("open", "");
      await expect(proof.locator("details").filter({ has: proofPage.locator("summary", { hasText: "Sample sources and integrity" }) })).not.toHaveAttribute("open", "");
      expect(await groups.evaluateAll(items => items.filter(item => item.hasAttribute("open")).length)).toBe(1);
      const preview = canonical.locator('pre[data-package-preview="canonical/model.json"]');
      await expect(preview).toHaveAccessibleName("Truncated preview · opening content");
      expect(await preview.textContent()).toBe(expectedPrefix);
      await expect(canonical).toContainText("Full file content digest");
      await expect(canonical).toContainText(canonicalFile.sha256);
      await expect(canonical).toContainText("the full emitted file, not this preview");
      await proof.evaluate(element => element.scrollIntoView({ block: "start", behavior: "instant" }));
      const initialCapture = test.info().outputPath(`package-proof-initial-canonical-open-${profile.name}.png`);
      await proof.screenshot({ path: initialCapture, animations: "disabled" });
      await test.info().attach(`package-proof-initial-canonical-open-${profile.name}`, { path: initialCapture, contentType: "image/png" });
      const canonicalSummary = canonical.locator(":scope > summary");
      await canonicalSummary.focus();
      await expect(canonicalSummary).toBeFocused();
      await proofPage.keyboard.press("Tab");
      await expect(preview).toBeFocused();
      await preview.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
      expect(await preview.evaluate(element => getComputedStyle(element).outlineStyle)).not.toBe("none");
      // Focus can still be moving the outer viewport when scrollIntoView returns, and a
      // late layout shift above the proof can move the preview out of bounds after that
      // one scroll (run 49049464677: this poll timed out at 5s in the 200-percent profile
      // on attempt and retry, while the same head passed Product QA). The assertion is
      // that the preview fits between the header and the viewport bottom, not that one
      // scroll lands it there, so re-centre inside the poll until the bounds hold.
      await expect.poll(() => preview.evaluate(element => {
        const box = element.getBoundingClientRect();
        const header = document.querySelector("[data-v34-header]")?.getBoundingClientRect();
        const fits = box.top >= (header?.bottom ?? 0) - 1 && box.bottom <= innerHeight;
        if (!fits) element.scrollIntoView({ block: "center", behavior: "instant" });
        return fits;
      }), { message: `preview fits below the header at ${profile.name}`, timeout: 15_000 }).toBe(true);
      const previewBox = await preview.evaluate(element => {
        const box = element.getBoundingClientRect();
        const header = document.querySelector("[data-v34-header]")?.getBoundingClientRect();
        return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, headerBottom: header?.bottom ?? 0, width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth, font: parseFloat(getComputedStyle(element.querySelector("code")!).fontSize), scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
      });
      expect(previewBox.left).toBeGreaterThanOrEqual(0);
      expect(previewBox.right).toBeLessThanOrEqual(previewBox.width);
      expect(previewBox.top).toBeGreaterThanOrEqual(previewBox.headerBottom - 1);
      expect(previewBox.bottom).toBeLessThanOrEqual(previewBox.height);
      expect(previewBox.font).toBeGreaterThanOrEqual(13);
      expect(previewBox.overflow).toBeLessThanOrEqual(1);
      expect(previewBox.scrollHeight).toBeGreaterThan(previewBox.clientHeight);
      await proofPage.keyboard.press("ArrowDown");
      await expect.poll(() => preview.evaluate(element => element.scrollTop), { message: `ArrowDown scrolls the preview at ${profile.name}`, timeout: 15_000 }).toBeGreaterThan(0);
      if (previewBox.scrollWidth > previewBox.clientWidth) {
        // The first positive offset can precede completion of native scrolling.
        // Settle that motion before testing the independent horizontal key.
        await expect.poll(() => preview.evaluate(async element => {
          const before = element.scrollTop;
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          return Math.abs(element.scrollTop - before) < 0.1;
        })).toBe(true);
        await expect(preview).toBeFocused();
        await proofPage.keyboard.press("ArrowRight");
        await expect.poll(() => preview.evaluate(element => element.scrollLeft), { message: `ArrowRight scrolls the preview at ${profile.name}`, timeout: 15_000 }).toBeGreaterThan(0);
      }
      for (const group of await groups.all()) {
        const summary = group.locator(":scope > summary");
        await summary.focus();
        await expect(summary).toBeFocused();
        if (await group.getAttribute("open") === null) await proofPage.keyboard.press("Enter");
        await expect(group).toHaveAttribute("open", "");
        for (const file of await group.locator("[data-package-file]").all()) {
          await expect(file).toBeVisible();
          await expect(file.locator("code").first()).toHaveText(await file.getAttribute("data-package-file") ?? "");
          await expect(file).toContainText(/sha256:[a-f0-9]{64}/);
        }
      }
      const integrity = proof.locator("details").filter({ has: proofPage.locator("summary", { hasText: "Sample sources and integrity" }) });
      const disclosure = integrity.locator(":scope > summary");
      await disclosure.focus();
      await expect(disclosure).toBeFocused();
      await proofPage.keyboard.press("Enter");
      await expect(integrity).toHaveAttribute("open", "");
      await expect(integrity).toContainText("they do not verify a signature");
      await expect(integrity).toContainText("A public sample compiled by the TypeScript sample engine.");
      await expect(integrity).toContainText("Reference render");
      await expect(integrity).toContainText("rather than an original SEC PDF");
      await expect(integrity).toContainText("tavonel-collection-compiler-ts-v1/explore-sample");

      const geometry = await proof.evaluate(element => {
        const boxes = [...element.querySelectorAll<HTMLElement>("summary, a, [data-package-file] > code, dd code")].map(target => {
          const box = target.getBoundingClientRect();
          const style = getComputedStyle(target);
          const range = document.createRange();
          range.selectNodeContents(target);
          const text = range.getBoundingClientRect();
          return {
            text: target.textContent, interactive: target.matches("summary, a"),
            left: box.left, right: box.right, width: box.width, height: box.height,
            font: parseFloat(style.fontSize), clamp: style.webkitLineClamp,
            textLeft: text.left, textRight: text.right, textBottom: text.bottom, bottom: box.bottom,
          };
        });
        return { width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth, boxes };
      });
      expect(geometry.overflow, profile.name).toBeLessThanOrEqual(1);
      for (const box of geometry.boxes) {
        expect(box.left, box.text ?? "").toBeGreaterThanOrEqual(-1);
        expect(box.right, box.text ?? "").toBeLessThanOrEqual(geometry.width + 1);
        expect(box.font).toBeGreaterThanOrEqual(13);
        expect(box.clamp).toBe("none");
        expect(box.textLeft).toBeGreaterThanOrEqual(box.left - 1);
        expect(box.textRight).toBeLessThanOrEqual(box.right + 1);
        expect(box.textBottom).toBeLessThanOrEqual(box.bottom + 1);
        if (box.interactive) {
          expect(box.height).toBeGreaterThanOrEqual(44);
          expect(box.width).toBeGreaterThanOrEqual(44);
        }
      }
      for (const link of await proof.locator("a").all()) {
        await link.focus();
        await expect(link).toBeFocused();
        await expect.poll(() => link.evaluate(target => {
          const box = target.getBoundingClientRect();
          const header = document.querySelector("[data-v34-header]")?.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return box.top >= (header?.bottom ?? 0) - 1 && box.bottom <= innerHeight && (hit === target || (hit !== null && target.contains(hit)));
        })).toBe(true);
        expect(await link.evaluate(target => getComputedStyle(target).outlineStyle)).not.toBe("none");
      }
      await disclosure.focus();
      await proofPage.keyboard.press("Enter");
      await expect(integrity).not.toHaveAttribute("open", "");
      await preview.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
      const scrolledCapture = test.info().outputPath(`package-proof-content-scrolled-${profile.name}.png`);
      await proofPage.screenshot({ path: scrolledCapture, animations: "disabled" });
      await test.info().attach(`package-proof-content-scrolled-${profile.name}`, { path: scrolledCapture, contentType: "image/png" });
    } finally {
      await context.close();
    }
  }
});
