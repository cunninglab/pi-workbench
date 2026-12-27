import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const WEB_DIR = path.join(ROOT, "apps/session-hub/web/public");
const FIXTURES = JSON.parse(
  fs.readFileSync(path.join(ROOT, "tests/fixtures/markdown-edge-cases.json"), "utf8"),
) as Array<{
  id: string;
  description: string;
  markdown: string;
  mustContain: string[];
  mustNotContain: string[];
}>;

test("M3.1 apps/session-hub/web/public contains required PWA & client assets", () => {
  for (const file of ["index.html", "md.js", "vlist.js", "app.js", "styles.css", "manifest.json", "icon.svg"]) {
    assert.equal(fs.existsSync(path.join(WEB_DIR, file)), true, `Missing required asset: ${file}`);
  }
  const html = fs.readFileSync(path.join(WEB_DIR, "index.html"), "utf8");
  assert.ok(html.includes('rel="manifest"'), "index.html must link PWA manifest");
  assert.ok(html.includes("viewport-fit=cover"), "index.html must include viewport-fit=cover for mobile PWA");
  assert.ok(html.includes("/styles.css"));
  assert.ok(html.includes("/md.js"));
  assert.ok(html.includes("/vlist.js"));
  assert.ok(html.includes("/app.js"));
});

test("M3.2 md.js safely passes all 16 markdown & XSS edge-case fixtures", () => {
  const mdSource = fs.readFileSync(path.join(WEB_DIR, "md.js"), "utf8");
  const sandbox: Record<string, unknown> = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(mdSource, sandbox);
  const renderMarkdown = (sandbox.window as any).renderMarkdown ?? (sandbox as any).renderMarkdown;
  assert.equal(typeof renderMarkdown, "function", "md.js must expose window.renderMarkdown(text)");

  for (const fx of FIXTURES) {
    const html = String(renderMarkdown(fx.markdown));
    for (const needle of fx.mustContain) {
      assert.ok(
        html.includes(needle),
        `Fixture "${fx.id}" failed mustContain(${JSON.stringify(needle)}). Got:\n${html}`,
      );
    }
    for (const banned of fx.mustNotContain) {
      assert.ok(
        !html.includes(banned),
        `Fixture "${fx.id}" failed mustNotContain(${JSON.stringify(banned)}). Got:\n${html}`,
      );
    }
  }
});
