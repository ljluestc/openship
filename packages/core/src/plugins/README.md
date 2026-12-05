# Plugins: manifest and package validation (Phase 1)

Validation for external, **declarative** Openship plugins, as described in
[ADR 0001](../../../../docs/adr/0001-external-plugin-architecture.md) (#521).
A plugin is data only: a `plugin.json` plus app templates. Nothing in a plugin
is executed.

This phase is validation only. Installing, storing, upgrading and rolling back
plugins, and reading archives safely, belong to Phase 2.

## Package layout

```text
plugin.json            # required
apps/<local-id>.json   # one per contributed app
assets/…               # optional, never read as templates
README.md, CHANGELOG.md, LICENSE
```

## API (`@repo/core`)

| Export | What it does |
| --- | --- |
| `parsePluginManifest(raw, { engineVersion? })` | Validates a parsed `plugin.json`. The gates run in order: `manifest-too-new`, `unknown-contribution`, `shape`, `engine-incompatible`. On success it returns the manifest with trust fields removed, and lists those fields in `ignoredFields`. |
| `validatePluginPackage(files, { engineVersion? })` | Validates the manifest and every contributed app. `files` maps each path inside the package to its text. |
| `pluginManifestSchema` | The zod schema. `apps/web/public/plugin.schema.json` is generated from it. |

## Rules

- **`id`** is `<publisher>.<name>`, lowercase `[a-z0-9-]`. `publisher` must equal the part before the dot.
- **`version`** is strict semver, with no leading `v`.
- **`engines.openship`** is a semver range, checked against the instance version.
- **`contributes`** accepts `apps` only. Any other contribution point is rejected, not ignored.
- **App ids.** An app in `apps/<stem>.json` must declare the id `<plugin id>.<stem>`, so a plugin app can never shadow a built-in app or another plugin's app.
- **Every app is validated** by the same `parseAppTemplate` that checks the curated catalog and custom apps.
- **Unlisted apps.** An `apps/*.json` file that `contributes.apps` doesn't list is rejected.
- **Trust is never self-declared.** Fields such as `verified`, `available` and `trustTier` are ignored. Apps always come back `verified: false, available: true`.
- **JSON limits.** Each JSON file is capped at 512 KB and 64 levels of nesting.

## Changing the manifest schema

Edit `manifest.ts`, then run:

```sh
cd packages/core && bun scripts/gen-plugin-schema.ts
```

`plugins.test.ts` fails if the committed `plugin.schema.json` is stale. A
breaking change needs a new `manifestVersion` and a bump of
`MAX_SUPPORTED_PLUGIN_MANIFEST`.
