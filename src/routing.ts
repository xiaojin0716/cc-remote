import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "node:os";
import { posix } from "node:path";
import { PREFIX } from "./names";
import type { RemotePaths } from "./skills";

/** These names remain native. Their MCP counterparts are the local project tools. */
export const NATIVE = ["Read", "Write", "Edit", "Glob", "Grep", "Bash"];
const within = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function memoryPath(path: string, config: string, home: string, cwd: string, custom: string[]) {
  const absolute = posix.resolve(cwd, path.replace(/^~(?=\/|$)/, home));
  if (custom.some((root) => posix.isAbsolute(root) && within(absolute, posix.normalize(root)))) return true;
  const projects = posix.join(config, "projects");
  if (!absolute.startsWith(`${projects}/`)) return false;
  const rest = absolute.slice(projects.length + 1).split("/");
  return rest.length >= 2 && rest[1] === "memory";
}

const nativeMemoryPath = (path: string, paths: RemotePaths) =>
  memoryPath(path, paths.remoteConfig, paths.remoteHome, paths.remoteCwd, paths.memoryDirs);

/** Conservative support for ordinary native memory housekeeping; mixed commands must be split. */
function memoryCommand(command: string, paths: RemotePaths) {
  if (/[;&|`<>$\n\\]/.test(command) || !/^(?:\s*(?:'[^']*'|"[^"]*"|[^\s'"\\]+))+\s*$/.test(command)) return false;
  const words = command.match(/'[^']*'|"[^"]*"|[^\s'"]+/g)!.map((s) => s.replace(/^(['"])(.*)\1$/, "$2"));
  if (!["ls", "cat", "mkdir", "rm", "rmdir", "touch", "cp", "mv"].includes(words[0]!)) return false;
  if (words.slice(1).some((word) => word.startsWith("-") && word !== "--" && !/^-[rRfipavlnd]+$/.test(word))) return false;
  const operands = words.slice(1).filter((word) => !word.startsWith("-"));
  return operands.length > 0 && operands.every((word) => nativeMemoryPath(word, paths));
}

export function localMemoryError(name: string, input: Record<string, unknown>, paths: RemotePaths, cwd: string): string | undefined {
  const home = homedir();
  const isMemory = (path: string) => nativeMemoryPath(path, paths) || memoryPath(path, posix.join(home, ".claude"), home, cwd, []);
  const found = [input, localInput(name, input, paths, cwd)].some((args) => {
    const target = args.file_path ?? args.notebook_path ?? args.path;
    if (typeof target === "string" && isMemory(target)) return true;
    if (name !== "Bash" && name !== "PowerShell") return false;
    const command = String(args.command ?? "").replace(/\$\{HOME\}|\$HOME/g, home);
    return (command.match(/(?:\/|~\/)[^\s'";|<>]+/g) ?? []).some(isMemory);
  });
  if (found) return `Auto memory belongs to remote Claude. Use native ${name} with the original remote memory path; do not use ${PREFIX}${name} or a local memory path.`;
}

/** Only path-bearing fields are translated. File content, grep patterns and edit strings are data. */
export function localInput(name: string, input: Record<string, unknown>, paths: RemotePaths, cwd: string): Record<string, unknown> {
  const mappings = [...paths.skills, [paths.remoteCwd, cwd] as [string, string]].sort((a, b) => b[0].length - a[0].length);
  const out = { ...input };
  for (const key of ["file_path", "notebook_path", "path"]) {
    if (typeof out[key] !== "string") continue;
    const path = out[key].replace(/^~(?=\/|$)/, paths.remoteHome);
    const mapping = mappings.find(([from]) => within(path, from));
    if (mapping) out[key] = mapping[1] + path.slice(mapping[0].length);
  }
  if ((name === "Bash" || name === "PowerShell") && typeof out.command === "string") {
    // Literal absolute paths in commands, including quoted paths. Computed paths are not shell-parsed.
    const pattern = new RegExp(`(?:${mappings.map(([from]) => escape(from)).join("|")})(?=/|[\\s'";|<>)]|$)`, "g");
    out.command = out.command.replace(pattern, (from) => mappings.find(([key]) => key === from)![1]);
  }
  return out;
}

/** Do not return "allow": native permissions and remote hooks must still make their own decision. */
export function nativeMemoryHook(paths: RemotePaths, cwd = process.cwd()): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const name = input.tool_name;
    const args = (input.tool_input ?? {}) as Record<string, unknown>;
    let reason: string | undefined;
    if (name.startsWith(PREFIX)) reason = localMemoryError(name.slice(PREFIX.length), args, paths, cwd);
    else if (NATIVE.includes(name)) {
      const target = args.file_path ?? args.path;
      const memory = name === "Bash" ? memoryCommand(String(args.command ?? ""), paths) : typeof target === "string" && nativeMemoryPath(target, paths);
      if (!memory) reason = `Native ${name} is reserved for remote auto memory. Use ${PREFIX}${name} for project files and skill references/scripts on the user's machine. For memory use its absolute remote path; split mixed shell commands into separate calls.`;
    }
    return reason ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } } : {};
  };
}
