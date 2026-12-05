import * as z from "zod";
import { valid, validRange } from "semver";
import { satisfiesRange } from "../updates/semver";

/**
 * `plugin.json` — the manifest of an external, declarative Openship plugin
 * (ADR 0001, Phase 1; issue #521).
 *
 * A plugin is data only: a manifest plus app templates. Nothing in a plugin is
 * ever executed by Openship. This module is the single validator for the
 * manifest; `apps/web/public/plugin.schema.json` is GENERATED from
 * `pluginManifestSchema` (`bun scripts/gen-plugin-schema.ts`) and a drift test
 * keeps the two identical.
 *
 * Gate order matters and mirrors `parseAppTemplate`:
 *   1. `manifestVersion` newer than this build → `manifest-too-new` (never a
 *      partial parse of a shape we don't understand),
 *   2. an unknown contribution point → `unknown-contribution` (rejected, not
 *      ignored, so an author never ships something they think is active),
 *   3. shape → `shape`,
 *   4. `engines.openship` vs this instance → `engine-incompatible`.
 *
 * Trust is decided by the server, never by the package: trust-looking fields
 * are stripped and reported in `ignoredFields`.
 */

/** Highest `manifestVersion` this build understands. */
export const MAX_SUPPORTED_PLUGIN_MANIFEST = 1;

/** Contribution points core accepts. v1 is `apps` only (ADR D2). */
export const PLUGIN_CONTRIBUTION_POINTS = ["apps"] as const;
export type PluginContributionPoint = (typeof PLUGIN_CONTRIBUTION_POINTS)[number];

/** Fields a package might use to claim trust. Never honoured (ADR D5). */
export const PLUGIN_TRUST_FIELDS = [
  "verified",
  "available",
  "trust",
  "trustTier",
  "signed",
  "official",
] as const;

/** One lowercase kebab segment: `acme`, `analytics-stack`. */
const SEGMENT = "[a-z0-9]+(?:-[a-z0-9]+)*";
/** `publisher.name`. */
export const PLUGIN_ID_PATTERN = `^${SEGMENT}\\.${SEGMENT}$`;
/** A contributed app file: `apps/<local-id>.json`. */
export const PLUGIN_APP_PATH_PATTERN = `^apps/${SEGMENT}\\.json$`;

const MAX_ID_LENGTH = 100;
/** Generous for a curated set of apps, small enough to bound package work. */
export const MAX_PLUGIN_APPS = 50;

const strictSemver = z
  .string()
  .max(64)
  .refine((v) => valid(v) === v, { message: "version must be strict semver, e.g. 1.2.0" });

export const pluginManifestSchema = z
  .object({
    $schema: z.string().optional(),
    manifestVersion: z
      .number()
      .int()
      .min(1)
      .describe("Manifest format version. This build understands up to 1."),
    id: z
      .string()
      .max(MAX_ID_LENGTH)
      .regex(new RegExp(PLUGIN_ID_PATTERN), "id must be publisher.name in lowercase [a-z0-9-]")
      .describe("Globally unique id: `<publisher>.<name>`, lowercase [a-z0-9-]."),
    name: z.string().trim().min(1).max(100).describe("Display name."),
    version: strictSemver.describe("Strict semver version of this package, e.g. 1.2.0."),
    publisher: z
      .string()
      .regex(new RegExp(`^${SEGMENT}$`), "publisher must be lowercase [a-z0-9-]")
      .max(50)
      .describe("Publisher handle. Must equal the part of `id` before the dot."),
    description: z.string().max(500).optional().describe("One-line summary."),
    license: z.string().max(100).optional().describe("SPDX license identifier."),
    homepage: z
      .string()
      .max(2048)
      .regex(/^https:\/\//, "homepage must be an https:// URL")
      .optional()
      .describe("Project homepage (https)."),
    engines: z
      .object({
        openship: z
          .string()
          .max(200)
          .refine((r) => !!r.trim() && validRange(r) !== null, {
            message: "engines.openship must be a valid semver range",
          })
          .describe("Semver range of Openship versions this plugin supports, e.g. >=1.40.0 <2.0.0."),
      })
      .describe("Host compatibility."),
    contributes: z
      .strictObject({
        apps: z
          .array(
            z
              .string()
              .regex(new RegExp(PLUGIN_APP_PATH_PATTERN), "app paths must be apps/<id>.json")
              .describe("Path of an app template inside the package."),
          )
          .min(1)
          .max(MAX_PLUGIN_APPS)
          .describe("App templates this plugin contributes."),
      })
      .describe("What the plugin adds to Openship. v1 supports `apps` only."),
  })
  .superRefine((m, ctx) => {
    if (m.id.split(".")[0] !== m.publisher) {
      ctx.addIssue({ code: "custom", path: ["publisher"], message: "publisher must match the id prefix" });
    }
    const seen = new Set<string>();
    m.contributes.apps.forEach((path, i) => {
      if (seen.has(path)) {
        ctx.addIssue({ code: "custom", path: ["contributes", "apps", i], message: `duplicate app path ${path}` });
      }
      seen.add(path);
    });
  })
  .meta({
    title: "Openship plugin manifest",
    description:
      "plugin.json for an external, declarative Openship plugin. See docs/adr/0001-external-plugin-architecture.md.",
  });

export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export type PluginManifestRejection =
  | { ok: false; reason: "shape"; detail: string }
  | { ok: false; reason: "manifest-too-new"; detail: string }
  | { ok: false; reason: "unknown-contribution"; detail: string }
  | { ok: false; reason: "engine-incompatible"; detail: string };

export type PluginManifestResult =
  | { ok: true; manifest: PluginManifest; ignoredFields: string[] }
  | PluginManifestRejection;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function issueDetail(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid manifest";
  const path = issue.path.join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

/**
 * Validate a parsed `plugin.json`. `engineVersion` is this instance's Openship
 * version; omit it to skip the engine gate (pure-shape checks, tooling).
 */
export function parsePluginManifest(
  raw: unknown,
  opts?: { engineVersion?: string },
): PluginManifestResult {
  if (!isRecord(raw)) return { ok: false, reason: "shape", detail: "plugin.json must be a JSON object" };

  const version = raw.manifestVersion;
  if (typeof version === "number" && Number.isInteger(version) && version > MAX_SUPPORTED_PLUGIN_MANIFEST) {
    return { ok: false, reason: "manifest-too-new", detail: `manifestVersion ${version}` };
  }

  if (isRecord(raw.contributes)) {
    const unknown = Object.keys(raw.contributes).filter(
      (k) => !(PLUGIN_CONTRIBUTION_POINTS as readonly string[]).includes(k),
    );
    if (unknown.length) {
      return { ok: false, reason: "unknown-contribution", detail: unknown.join(", ") };
    }
  }

  const parsed = pluginManifestSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "shape", detail: issueDetail(parsed.error) };

  const range = parsed.data.engines.openship;
  if (opts?.engineVersion && !satisfiesRange(opts.engineVersion, range)) {
    return {
      ok: false,
      reason: "engine-incompatible",
      detail: `requires Openship ${range}, this is ${opts.engineVersion}`,
    };
  }

  const ignoredFields = PLUGIN_TRUST_FIELDS.filter((f) => f in raw);
  return { ok: true, manifest: parsed.data, ignoredFields };
}

/** The app id a contributed file must declare: `<plugin id>.<file stem>`. */
export function pluginAppId(pluginId: string, appPath: string): string {
  const stem = appPath.slice("apps/".length, -".json".length);
  return `${pluginId}.${stem}`;
}
