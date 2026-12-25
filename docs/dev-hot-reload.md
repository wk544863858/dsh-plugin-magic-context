# Develop with hot reload (local development only)

This procedure is for local iteration on DSH Desktop only. `scripts/dev-hmr.mjs`
and this document are not included in the published package or release artifacts.

For local iteration, point the desktop profile at this checkout with a `link:`
dependency instead of replacing a tarball on every edit. This is a development
install, not the release install: tarballs remain the canonical local package,
and publishing is unchanged.

1. In `~/.dsh/profiles/desktop/package.json`, set the dependency to the
   workspace path, for example
   `"dsh-plugin-magic-context": "link:E:/path/to/dsh-plugin-magic-context"`.
   Run `pnpm install --offline --ignore-scripts --force --dir ~/.dsh/profiles/desktop`.
   On Windows `node_modules/dsh-plugin-magic-context` is then a junction, and
   Node resolves the plugin's modules from the workspace `lib/`.
2. Run `npm run dev` in this checkout. The script starts incremental
   `tsc --watch -p tsconfig.build.json` and copies `src/client/index.js` to
   `lib/client.js` on changes.
3. After `tsc` reports zero errors, the script updates one semantically inert
   comment at the end of the profile's `cordis.patch.yml`:
   `# magic-context dev-hmr build: <stamp>`. DSH's built-in HMR watches that
   patch (even with its source-module `root` left at `[]`). The content change
   makes HMR recompose the profile; because the package is linked and its
   emitted files changed, HMR evicts the old modules and remounts the adapter
   from the freshly built `lib/` in the same host process. No tarball,
   reinstall, manual profile edit, or restart is needed per edit. The one-time
   link/install itself takes effect on the next recomposition or launch.

`npm run dev -- --no-signal` (or `MAGIC_CONTEXT_DEV_HMR=0`) only watches and
builds; it is useful for a non-linked install where the profile marker cannot
trigger a reload. `DSH_PROFILE_DIR` overrides the default profile location.
The signal is skipped with a warning when the installed package is not linked
to this checkout. The script only edits its own marker comment; it never kills
the host or changes another setting.

To confirm a live remount, compare the boot rows written by the adapter:

```sql
SELECT id, datetime(at/1000,'unixepoch','localtime') AS local_time,
       json_extract(data,'$.adapter.pid') AS pid,
       json_extract(data,'$.adapter.version') AS version
FROM journal WHERE kind='boot' AND summary LIKE 'adapter booted%'
ORDER BY id DESC LIMIT 5;
```

A rebuild produces a newer row with the same host `pid` and the new
`adapter.version`; the boot record also carries Node/Electron runtime and
platform/architecture. The browser half is a plain copied file: a client-only
change updates `lib/client.js` and requests the same recomposition, but any
already-open browser page may still need a refresh. Host module HMR does not
implicitly rebuild a client bundle watcher. To return to the release install,
restore the profile dependency to the packed `file:` tarball, rerun the offline
`pnpm install --force`, and remove the dev-hmr comment if desired.
