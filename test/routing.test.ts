import { afterAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rewriter } from "../src/proxy";
import { nativeMemoryHook } from "../src/routing";
import type { RemotePaths } from "../src/skills";
import { localTools } from "../src/tools";

const dir = mkdtempSync(join(tmpdir(), "cc-routing-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const paths: RemotePaths = {
  remoteHome: "/remote", remoteConfig: "/remote/.claude", remoteCwd: "/remote/.cc-remote/ws/box/local/project",
  memoryDirs: ["/custom-memory"], skills: [["/remote/.claude/skills/push", join(dir, "skill")]],
};
const memory = "/remote/.claude/projects/-remote-project/memory/MEMORY.md";

describe("execution-side paths", () => {
  test("does not rewrite native hook inputs or mistake local MCP hooks for native ones", () => {
    const r = rewriter({ cwd: "/local/project", hostDir: ".cc-remote/ws/box/local/project", mode: "default" });
    const input = { tool_name: "mcp__cc__Read", tool_input: { file_path: "/remote/.cc-remote/ws/box/local/project/src/a.ts" } };
    const frame = JSON.stringify({ type: "control_request", request: { subtype: "hook_callback", input } });
    expect(JSON.parse(r.outbound(frame, () => {})!).request.input).toEqual(input);
  });
  test("native memory keeps the host's permission checks; native project operations are rejected", async () => {
    const hook = nativeMemoryHook(paths);
    const call = (name: string, input: object) => hook({ hook_event_name: "PreToolUse", session_id: "s", transcript_path: "", cwd: paths.remoteCwd, tool_use_id: "t", tool_name: name, tool_input: input }, "t", { signal: new AbortController().signal });
    for (const name of ["Read", "Write", "Edit"]) {
      expect(await call(name, { file_path: memory })).toEqual({});
      expect(await call(name, { file_path: "/custom-memory/note.md" })).toEqual({});
      expect(await call(name, { file_path: "src/main.ts" })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
      expect(await call(name, { file_path: memory + "/../../other/file" })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    }
    expect(await call("Glob", { path: "/remote/.claude/projects/p/memory", pattern: "**/*.md" })).toEqual({});
    expect(await call("Bash", { command: `mkdir -p '/remote/.claude/projects/p/memory'` })).toEqual({});
    expect(await call("Bash", { command: `cat '${memory}' src/main.ts` })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await call("Bash", { command: `cp --target-directory=/project '${memory}'` })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await call("Bash", { command: "git status" })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await call("mcp__cc__Read", { file_path: "/local/project/src/main.ts" })).toEqual({});
  });
  test("native memory permission input/rules stay remote, including a custom directory under the shadow project", () => {
    const r = rewriter({ cwd: dir, hostDir: ".cc-remote/ws/box/local/project", mode: "acceptEdits", paths });
    const input = { file_path: paths.remoteCwd + "/memory/note", content: "native" };
    const request = { type: "control_request", request_id: "remote-write", request: { subtype: "can_use_tool", tool_name: "Write", input } };
    const replies: string[] = [];
    expect(JSON.parse(r.outbound(JSON.stringify(request), (s) => replies.push(s))!)).toEqual(request);
    expect(replies).toEqual([]);
    const response = { type: "control_response", response: { request_id: "remote-write", response: { behavior: "allow", updatedInput: input, updatedPermissions: [{ rules: [{ toolName: "Write" }] }] } } };
    expect(JSON.parse(r.inbound(JSON.stringify(response)))).toEqual(response);
    const local = { type: "control_request", request: { subtype: "can_use_tool", tool_name: "mcp__cc__Write", input: { file_path: paths.remoteCwd + "/note", content: paths.remoteCwd } } };
    expect(r.outbound(JSON.stringify(local), (s) => replies.push(s))).toBeNull();
    expect(JSON.parse(replies[0]!).response.response.updatedInput).toEqual({ file_path: join(dir, "note"), content: paths.remoteCwd });
  });
  test("MCP reads/scripts execute mapped local skill files without changing write content", async () => {
    await Bun.write(join(dir, "skill/references/workflow.md"), "local reference");
    await Bun.write(join(dir, "skill/scripts/run.sh"), "printf local-script");
    const server = localTools(dir, paths);
    const client = new Client({ name: "offline-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(a);
    await client.connect(b);
    try {
      const read = await client.callTool({ name: "Read", arguments: { file_path: "/remote/.claude/skills/push/references/workflow.md" } });
      expect(JSON.stringify(read)).toContain("local reference");
      const bash = await client.callTool({ name: "Bash", arguments: { command: "sh '/remote/.claude/skills/push/scripts/run.sh'" } });
      expect(JSON.stringify(bash)).toContain("local-script");
      const content = "Literal /remote/.claude/skills/push must stay unchanged.";
      await client.callTool({ name: "Write", arguments: { file_path: join(dir, "note"), content } });
      expect(await Bun.file(join(dir, "note")).text()).toBe(content);
      const denied = await client.callTool({ name: "Write", arguments: { file_path: memory, content: "do not write locally" } });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain("native Write");
      expect(await Bun.file(memory).exists()).toBe(false);
    } finally {
      await client.close();
      await server.instance.close();
    }
  });
});
