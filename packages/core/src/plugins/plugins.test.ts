import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPluginSchema, pluginSchemaPath } from "../../scripts/gen-plugin-schema";
import {
  MAX_PLUGIN_APPS,
  MAX_SUPPORTED_PLUGIN_MANIFEST,
  PLUGIN_TRUST_FIELDS,
  parsePluginManifest,
  pluginAppId,
} from "./manifest";
import { MAX_PLUGIN_JSON_BYTES, MAX_PLUGIN_JSON_DEPTH, validatePluginPackage } from "./package";
import { getAppTemplate } from "../app-templates";
import * as core from "../index";

const fixtureDir = fileURLToPath(new URL("./fixtures/acme.dev-tools/", import.meta.url));

/** Read a fixture package the way Phase 2's archive reader will hand it over. */
function readPackage(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else files[relative(dir, full).split("\\").join("/")] = readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return files;
}

const pkg = readPackage(fixtureDir);
const manifest = JSON.parse(pkg["plugin.json"]!) as Record<string, unknown>;
const app = JSON.parse(pkg["apps/it-tools.json"]!) as Record<string, unknown>;

const withManifest = (patch: Record<string, unknown>) => ({
  ...pkg,
  "plugin.json": JSON.stringify({ ...manifest, ...patch }),
});
const withApp = (patch: Record<string, unknown>) => ({
  ...pkg,
  "apps/it-tools.json": JSON.stringify({ ...app, ...patch }),
});

describe("published plugin.schema.json", () => {
  it("is in sync with the validator (run `bun scripts/gen-plugin-schema.ts`)", () => {
    expect(JSON.parse(readFileSync(pluginSchemaPath, "utf8"))).toEqual(buildPluginSchema());
  });

  it("requires exactly the fields the validator requires and forbids unknown contribution points", () => {
    const schema = buildPluginSchema() as {
      required: string[];
      properties: Record<string, { additionalProperties?: boolean; properties?: Record<string, unknown> }>;
    };
    expect(schema.required.sort()).toEqual(
      ["contributes", "engines", "id", "manifestVersion", "name", "publisher", "version"].sort(),
    );
    expect(schema.properties.contributes!.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties.contributes!.properties!)).toEqual(["apps"]);
  });

  it("the fixture manifest points at the published schema", () => {
    expect(manifest.$schema).toBe((buildPluginSchema() as { $id: string }).$id);
  });
});

describe("valid fixture plugin", () => {
  it("passes with apps normalized to unverified", () => {
    const result = validatePluginPackage(pkg, { engineVersion: "1.40.0" });
    expect(result).toMatchObject({ ok: true, ignoredFields: [] });
    if (!result.ok) return;
    expect(result.manifest.id).toBe("acme.dev-tools");
    expect(result.apps.map((a) => a.id)).toEqual(["acme.dev-tools.it-tools"]);
    expect(result.apps[0]).toMatchObject({ verified: false, available: true });
  });

  it("passes without an engine version (shape-only tooling)", () => {
    expect(validatePluginPackage(pkg).ok).toBe(true);
  });

  it("is exported from @repo/core", () => {
    expect(core.validatePluginPackage).toBe(validatePluginPackage);
    expect(core.parsePluginManifest).toBe(parsePluginManifest);
  });
});

describe("manifest gate", () => {
  const cases: Array<[string, Record<string, unknown>, string, RegExp?]> = [
    ["missing id", { id: undefined }, "shape", /^id:/],
    ["id without publisher", { id: "dev-tools" }, "shape", /^id:/],
    ["uppercase id", { id: "Acme.dev-tools" }, "shape", /^id:/],
    ["id with three segments", { id: "acme.dev.tools" }, "shape", /^id:/],
    ["publisher differs from id prefix", { publisher: "other" }, "shape", /publisher must match/],
    ["leading v in version", { version: "v1.2.0" }, "shape", /strict semver/],
    ["partial version", { version: "1.2" }, "shape", /strict semver/],
    ["invalid engines range", { engines: { openship: "not a range" } }, "shape", /engines\.openship/],
    ["empty engines range", { engines: { openship: " " } }, "shape", /engines\.openship/],
    ["missing engines", { engines: undefined }, "shape", /^engines/],
    ["non-https homepage", { homepage: "http://example.com" }, "shape", /homepage/],
    ["no apps", { contributes: { apps: [] } }, "shape", /contributes\.apps/],
    ["app path outside apps/", { contributes: { apps: ["../evil.json"] } }, "shape", /apps\/<id>\.json/],
    ["nested app path", { contributes: { apps: ["apps/x/y.json"] } }, "shape", /apps\/<id>\.json/],
    ["duplicate app path", { contributes: { apps: ["apps/it-tools.json", "apps/it-tools.json"] } }, "shape", /duplicate/],
    [
      "too many apps",
      { contributes: { apps: Array.from({ length: MAX_PLUGIN_APPS + 1 }, (_, i) => `apps/a${i}.json`) } },
      "shape",
    ],
    ["manifestVersion 0", { manifestVersion: 0 }, "shape", /manifestVersion/],
    ["manifestVersion as string", { manifestVersion: "1" }, "shape", /manifestVersion/],
    ["newer manifestVersion", { manifestVersion: MAX_SUPPORTED_PLUGIN_MANIFEST + 1, id: 42 }, "manifest-too-new"],
    ["unknown contribution point", { contributes: { apps: ["apps/it-tools.json"], "api.route": [] } }, "unknown-contribution", /api\.route/],
    ["code hook contribution", { contributes: { "install.phase": ["hook.js"] } }, "unknown-contribution"],
  ];

  for (const [name, patch, reason, detail] of cases) {
    it(`rejects ${name} → ${reason}`, () => {
      const result = parsePluginManifest({ ...manifest, ...patch });
      expect(result).toMatchObject({ ok: false, reason });
      if (detail && !result.ok) expect(result.detail).toMatch(detail);
      // The package validator surfaces the same decision.
      expect(validatePluginPackage(withManifest(patch))).toMatchObject({ ok: false, reason });
    });
  }

  it("rejects a non-object manifest", () => {
    for (const raw of [null, [], "plugin", 1]) {
      expect(parsePluginManifest(raw)).toMatchObject({ ok: false, reason: "shape" });
    }
  });

  it("gates engines.openship against this instance's version", () => {
    expect(parsePluginManifest(manifest, { engineVersion: "1.0.0" }).ok).toBe(true);
    expect(parsePluginManifest(manifest, { engineVersion: "1.99.3" }).ok).toBe(true);
    for (const engineVersion of ["0.9.9", "2.0.0", "not-a-version"]) {
      expect(parsePluginManifest(manifest, { engineVersion })).toMatchObject({
        ok: false,
        reason: "engine-incompatible",
      });
    }
    expect(
      parsePluginManifest({ ...manifest, engines: { openship: "^1.2.0 || ^2.0.0" } }, { engineVersion: "2.3.0" }).ok,
    ).toBe(true);
  });

  it("strips and reports trust fields instead of honouring them", () => {
    const claims = Object.fromEntries(PLUGIN_TRUST_FIELDS.map((f) => [f, true]));
    const result = parsePluginManifest({ ...manifest, ...claims });
    expect(result).toMatchObject({ ok: true, ignoredFields: [...PLUGIN_TRUST_FIELDS] });
    if (!result.ok) return;
    for (const field of PLUGIN_TRUST_FIELDS) expect(result.manifest).not.toHaveProperty(field);
  });

  it("ignores unknown non-trust top-level keys (forward-compatible within a manifestVersion)", () => {
    const result = parsePluginManifest({ ...manifest, keywords: ["tools"] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest).not.toHaveProperty("keywords");
  });
});

describe("package gate", () => {
  it("requires plugin.json", () => {
    const { "plugin.json": _, ...rest } = pkg;
    expect(validatePluginPackage(rest)).toMatchObject({ ok: false, reason: "missing-manifest" });
  });

  it("rejects malformed, oversized and over-deep JSON", () => {
    expect(validatePluginPackage({ ...pkg, "plugin.json": "{" })).toMatchObject({ ok: false, reason: "invalid-json" });
    expect(
      validatePluginPackage({ ...pkg, "apps/it-tools.json": " ".repeat(MAX_PLUGIN_JSON_BYTES + 1) }),
    ).toMatchObject({ ok: false, reason: "invalid-json", detail: expect.stringMatching(/exceeds/) });
    const deep = "[".repeat(MAX_PLUGIN_JSON_DEPTH + 2) + "]".repeat(MAX_PLUGIN_JSON_DEPTH + 2);
    expect(validatePluginPackage({ ...pkg, "apps/it-tools.json": deep })).toMatchObject({
      ok: false,
      reason: "invalid-json",
      detail: expect.stringMatching(/nests deeper/),
    });
  });

  it("rejects a listed app that is missing from the package", () => {
    const { "apps/it-tools.json": _, ...rest } = pkg;
    expect(validatePluginPackage(rest)).toMatchObject({ ok: false, reason: "missing-app" });
  });

  it("rejects an app file the manifest does not list", () => {
    expect(validatePluginPackage({ ...pkg, "apps/extra.json": "{}" })).toMatchObject({
      ok: false,
      reason: "unlisted-app",
      detail: expect.stringMatching(/apps\/extra\.json/),
    });
  });

  it("runs every app through the catalog's parseAppTemplate gate", () => {
    expect(validatePluginPackage(withApp({ kind: "bogus" }))).toMatchObject({
      ok: false,
      reason: "invalid-app",
      detail: expect.stringMatching(/^apps\/it-tools\.json: shape/),
    });
    expect(validatePluginPackage(withApp({ schemaVersion: 99 }))).toMatchObject({
      ok: false,
      reason: "invalid-app",
      detail: expect.stringMatching(/schema-too-new/),
    });
    expect(validatePluginPackage(withApp({ minEngine: "1.50.0" }), { engineVersion: "1.40.0" })).toMatchObject({
      ok: false,
      reason: "invalid-app",
      detail: expect.stringMatching(/engine-too-new/),
    });
  });

  it("requires app ids namespaced as <plugin id>.<file stem>, so built-ins cannot be shadowed", () => {
    expect(pluginAppId("acme.dev-tools", "apps/it-tools.json")).toBe("acme.dev-tools.it-tools");
    for (const id of ["it-tools", "postgresql", "other.plugin.it-tools", "acme.dev-tools.other"]) {
      expect(validatePluginPackage(withApp({ id }))).toMatchObject({ ok: false, reason: "app-id-mismatch" });
    }
    // The shadowing the namespace rules out is real: these are built-in ids.
    expect(getAppTemplate("it-tools")).toBeDefined();
    expect(getAppTemplate("postgresql")).toBeDefined();
  });

  it("forces verified/available on apps and reports the ignored claims", () => {
    const result = validatePluginPackage(withApp({ verified: true, available: false }));
    expect(result).toMatchObject({
      ok: true,
      ignoredFields: ["apps/it-tools.json:verified", "apps/it-tools.json:available"],
    });
    if (result.ok) expect(result.apps[0]).toMatchObject({ verified: false, available: true });
  });

  it("validates multi-app packages in manifest order", () => {
    const second = { ...app, id: "acme.dev-tools.tools-two", name: "Tools two" };
    const result = validatePluginPackage({
      ...withManifest({ contributes: { apps: ["apps/tools-two.json", "apps/it-tools.json"] } }),
      "apps/tools-two.json": JSON.stringify(second),
    });
    expect(result.ok && result.apps.map((a) => a.id)).toEqual([
      "acme.dev-tools.tools-two",
      "acme.dev-tools.it-tools",
    ]);
  });

  it("does not read non-app files (README, assets) as templates", () => {
    expect(validatePluginPackage({ ...pkg, "assets/logo.svg": "<svg/>", "CHANGELOG.md": "# 1.2.0" }).ok).toBe(true);
  });
});
