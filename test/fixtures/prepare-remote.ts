// Runs in a separate process with temporary HOME and fake SSH. Never calls the spawner/query().
import assert from "node:assert/strict";
import { join } from "node:path";
import { remote } from "../../src/options";

const cwd = process.env.CC_TEST_CWD!;
const remoteHome = process.env.CC_TEST_REMOTE!;
const seen: any[] = [];
const options = await remote("fake")({
  cwd,
  hooks: { PreToolUse: [{ matcher: "Write", hooks: [async (input) => { seen.push(input); return {}; }] }] },
});
for (const name of ["Read", "Write", "Edit", "Glob", "Grep", "Bash"]) {
  assert.equal(options.toolAliases?.[name], undefined);
  assert.equal(options.disallowedTools?.includes(name), false);
}
assert.ok(options.allowedTools?.includes("mcp__cc__Read"));
const callbacks = options.hooks!.PreToolUse!.flatMap((m) => m.hooks);
const input = { hook_event_name: "PreToolUse" as const, session_id: "s", transcript_path: "", cwd: "/remote/work", tool_use_id: "t", tool_name: "mcp__cc__Write", tool_input: { file_path: join(remoteHome, ".claude/skills/push/SKILL.md"), content: remoteHome } };
for (const hook of callbacks) await hook(input, "t", { signal: new AbortController().signal });
assert.equal(seen.length, 1);
assert.equal(seen[0].tool_name, "Write");
assert.equal(seen[0].tool_input.file_path, join(process.env.HOME!, ".claude/skills/push/SKILL.md"));
assert.equal(seen[0].tool_input.content, remoteHome);
for (const hook of callbacks) {
  const output = await hook({ ...input, tool_name: "Write", tool_input: { file_path: join(remoteHome, ".claude/projects/p/memory/note.md") } }, "t", { signal: new AbortController().signal });
  assert.deepEqual(output, {});
}
assert.equal(seen.length, 1, "native memory must not trigger ACP's local file preview");
await (options.mcpServers!.cc as any).instance.close();
console.log("remote options and hooks verified without starting Claude");
