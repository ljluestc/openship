import type { AppTemplate } from "../app-templates";
import { getAppTemplate } from "../app-templates";
import { parseAppTemplate } from "../apps/schema";
import {
  parsePluginManifest,
  pluginAppId,
  type PluginManifest,
  type PluginManifestRejection,
} from "./manifest";

/**
 * Validate the CONTENTS of a declarative plugin package: `plugin.json` plus
 * every app template it contributes (ADR 0001, Phase 1).
 *
 * Input is the package's text files keyed by their path inside the package
 * (`plugin.json`, `apps/foo.json`, …). Getting those files out of an archive
 * safely is Phase 2's archive validator; this function never touches the
 * filesystem and never executes anything.
 *
 * Rules on top of the manifest gate:
 *   - every listed app file exists, is bounded JSON, and passes the same
 *     `parseAppTemplate` gate as the curated catalog and custom apps;
 *   - each app's id is `<plugin id>.<file stem>`, so it can never shadow a
 *     built-in app or another plugin's app (and a built-in id is refused anyway);
 *   - an `apps/*.json` file the manifest does NOT list is rejected, so nothing
 *     looks shipped while being inactive;
 *   - `verified` / `available` are decided here, never by the file (same as
 *     custom apps): every app comes back `verified: false, available: true`.
 */

/** Per JSON file. App templates with inline Dockerfiles stay far below this. */
export const MAX_PLUGIN_JSON_BYTES = 512 * 1024;
/** Nesting depth limit for parsed JSON (defence against pathological input). */
export const MAX_PLUGIN_JSON_DEPTH = 64;

export type PluginPackageRejection =
  | PluginManifestRejection
  | { ok: false; reason: "missing-manifest"; detail: string }
  | { ok: false; reason: "invalid-json"; detail: string }
  | { ok: false; reason: "missing-app"; detail: string }
  | { ok: false; reason: "unlisted-app"; detail: string }
  | { ok: false; reason: "invalid-app"; detail: string }
  | { ok: false; reason: "app-id-mismatch"; detail: string }
  | { ok: false; reason: "app-id-shadows-builtin"; detail: string };

export interface ValidPluginPackage {
  ok: true;
  manifest: PluginManifest;
  /** Normalized templates (trust fields forced), in manifest order. */
  apps: AppTemplate[];
  /** Trust-looking fields the package declared and that were ignored. */
  ignoredFields: string[];
}

function depth(value: unknown, limit: number, current = 0): number {
  if (current > limit) return current;
  if (typeof value !== "object" || value === null) return current;
  let max = current;
  for (const child of Object.values(value)) {
    max = Math.max(max, depth(child, limit, current + 1));
    if (max > limit) break;
  }
  return max;
}

function readJson(
  files: Readonly<Record<string, string>>,
  path: string,
): { ok: true; value: unknown } | { ok: false; reason: "invalid-json"; detail: string } {
  const text = files[path]!;
  if (new TextEncoder().encode(text).length > MAX_PLUGIN_JSON_BYTES) {
    return { ok: false, reason: "invalid-json", detail: `${path} exceeds ${MAX_PLUGIN_JSON_BYTES} bytes` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    // diagnostics-ignore: malformed author JSON is returned to the author as a typed rejection.
    return { ok: false, reason: "invalid-json", detail: `${path}: ${(error as Error).message}` };
  }
  if (depth(value, MAX_PLUGIN_JSON_DEPTH) > MAX_PLUGIN_JSON_DEPTH) {
    return { ok: false, reason: "invalid-json", detail: `${path} nests deeper than ${MAX_PLUGIN_JSON_DEPTH}` };
  }
  return { ok: true, value };
}

export function validatePluginPackage(
  files: Readonly<Record<string, string>>,
  opts?: { engineVersion?: string },
): ValidPluginPackage | PluginPackageRejection {
  if (typeof files["plugin.json"] !== "string") {
    return { ok: false, reason: "missing-manifest", detail: "plugin.json is required at the package root" };
  }
  const rawManifest = readJson(files, "plugin.json");
  if (!rawManifest.ok) return rawManifest;
  const decision = parsePluginManifest(rawManifest.value, opts);
  if (!decision.ok) return decision;
  const { manifest } = decision;
  const ignored = new Set(decision.ignoredFields.map((f) => `plugin.json:${f}`));

  const listed = new Set(manifest.contributes.apps);
  const unlisted = Object.keys(files).filter((p) => /^apps\/[^/]+\.json$/.test(p) && !listed.has(p));
  if (unlisted.length) {
    return {
      ok: false,
      reason: "unlisted-app",
      detail: `${unlisted.sort().join(", ")} not listed in contributes.apps`,
    };
  }

  const apps: AppTemplate[] = [];
  for (const path of manifest.contributes.apps) {
    if (typeof files[path] !== "string") {
      return { ok: false, reason: "missing-app", detail: `${path} is listed but not in the package` };
    }
    const raw = readJson(files, path);
    if (!raw.ok) return raw;
    const app = parseAppTemplate(raw.value, opts);
    if (!app.ok) {
      return {
        ok: false,
        reason: "invalid-app",
        detail: `${path}: ${app.reason}${app.detail ? ` (${app.detail})` : ""}`,
      };
    }
    const tpl = raw.value as AppTemplate;
    const expected = pluginAppId(manifest.id, path);
    if (tpl.id !== expected) {
      return { ok: false, reason: "app-id-mismatch", detail: `${path} must declare id "${expected}", found "${tpl.id}"` };
    }
    // Unreachable while built-in ids carry no dot; kept as the ADR's second line of defence.
    if (getAppTemplate(tpl.id)) {
      return { ok: false, reason: "app-id-shadows-builtin", detail: `"${tpl.id}" is a built-in app id` };
    }
    for (const field of ["verified", "available"] as const) {
      if (field in tpl) ignored.add(`${path}:${field}`);
    }
    apps.push({ ...tpl, verified: false, available: true });
  }

  return { ok: true, manifest, apps, ignoredFields: [...ignored] };
}
