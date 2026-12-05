/**
 * Regenerate the published plugin manifest JSON Schema
 * (`apps/web/public/plugin.schema.json`) from the zod validator in
 * `src/plugins/manifest.ts`, so the two can never disagree.
 *
 *   bun scripts/gen-plugin-schema.ts
 *
 * A drift test asserts the committed file equals `buildPluginSchema()`, so
 * changing the validator without regenerating fails CI. Cross-field rules
 * (publisher = id prefix, unique app paths) and the version/engine gates live
 * only in the validator; the schema is for editor completion and authoring.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as z from "zod";
import { pluginManifestSchema } from "../src/plugins/manifest";

export const pluginSchemaPath = fileURLToPath(
  new URL("../../../apps/web/public/plugin.schema.json", import.meta.url),
);

export function buildPluginSchema(): Record<string, unknown> {
  const generated = z.toJSONSchema(pluginManifestSchema, { target: "draft-7", io: "input" }) as Record<
    string,
    unknown
  >;
  const { $schema, ...rest } = generated;
  return { $schema, $id: "https://openship.io/plugin.schema.json", ...rest };
}

if ((import.meta as { main?: boolean }).main) {
  writeFileSync(pluginSchemaPath, JSON.stringify(buildPluginSchema(), null, 2) + "\n");
  console.log("gen-plugin-schema: apps/web/public/plugin.schema.json regenerated");
}
