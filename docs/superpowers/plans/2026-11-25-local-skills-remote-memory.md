# Implementation plan

- [x] Regression tests: symlink package contents, incremental sync, scope isolation,
  backup behavior, local execution of mapped skill references/scripts.
- [x] Synchronize user/project skills before spawning Claude, preserving native roots.
- [x] Route native memory and local project tools separately; preserve hook identity,
  permissions and tool display, and test that remote memory is never written locally.
- [x] Run offline suite and type check, build/install local binary, verify help/version.
- [x] Document scope, rsync dependency, restart behavior and remaining live verification.

No remote Claude process, commits or pushes are part of this change.

## Verification (2026-11-25)

- `bun test`: 37 passed, 0 failed; `tsc --noEmit` passed.
- Fake SSH + real rsync + in-memory MCP verified synchronization, references/scripts,
  permissions and actual handler routing. A separate process verified session options/hooks.
- Real SSH synchronization to sgmac: 172 user entries, first sync 21.9 seconds.
  Final unchanged sync: 0 changes in 4.146 seconds. Timestamp-only checksum-equal
  differences are skipped; no repeated backup or transfer is needed for them.
- Native macOS binary compiled; installed at `~/.local/bin/cc-remote`, retaining the
  original binary under `~/.local/share/cc-remote/backups/`. Help/version smoke checked.
- Real Claude session behavior remains for the user's validation. Restart acpc to use
  the new bridge. No memory files/settings were migrated or synchronized.
