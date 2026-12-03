# Local skills, native remote memory

Approved scope: synchronize the local Claude skill entry points (user and project),
including symlink targets and supporting files. Keep native Skill discovery and names.
Translate skill paths before local tool execution. Do not synchronize credentials,
settings, plugins, legacy commands, transcripts, or memory as part of skill sync.

Use incremental rsync. Update only selected skill packages; retain remote-only skills.
Back up overwritten/deleted remote files outside Claude's discovery directories. Local
skill removal must not silently delete unrelated remote skills.

Memory remains owned by remote Claude: its configuration, location, loading and writes
remain native. Restore native file tools for memory and keep MCP tools for local project
files. The SDK's static tool aliases cannot route by path. Native tool hooks therefore
reject project operations with instructions to use the corresponding local MCP tool.
Local tools reject memory paths. Simple memory-only native shell commands are supported;
mixed shell commands must be split. This routing is not a shell security sandbox.

Do not start remote Claude for validation. Use temporary directories and fake SSH/CLI,
run existing offline tests, compile and install locally. Leave changes uncommitted.
