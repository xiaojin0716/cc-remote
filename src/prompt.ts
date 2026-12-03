import { $ } from "bun";
import { release, type } from "node:os";
import { dirname, join } from "node:path";
import { LOCAL, PREFIX } from "./names";
import { WINDOWS } from "./platform";
import { home } from "./tools/util";

const run = (cmd: ReturnType<typeof $>, cwd: string) => cmd.cwd(cwd).quiet().nothrow().text().then((s) => s.trim());

/** CLAUDE.md files claude would load for this directory: the user's, then every ancestor's, nearest last. */
async function memory(cwd: string): Promise<string> {
  const dirs: string[] = [];
  for (let d = cwd; ; d = dirname(d)) {
    dirs.unshift(d);
    if (d === dirname(d)) break;
  }
  const candidates = [
    join(home, ".claude", "CLAUDE.md"),
    ...dirs.flatMap((d) => [join(d, "CLAUDE.md"), join(d, ".claude", "CLAUDE.md"), join(d, "CLAUDE.local.md")]),
  ];
  const found: string[] = [];
  for (const path of new Set(candidates)) {
    const file = Bun.file(path);
    if (await file.exists()) found.push(`Contents of ${path}:\n\n${(await file.text()).trim()}`);
  }
  if (!found.length) return "";
  return `\n\n# claudeMd\nCodebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\n${found.join("\n\n")}`;
}

async function git(cwd: string): Promise<string> {
  const branch = await run($`git rev-parse --abbrev-ref HEAD`, cwd);
  if (!branch) return "";
  const status = (await run($`git status --short`, cwd)).split("\n").slice(0, 40).join("\n");
  const log = await run($`git log --oneline -5`, cwd);
  return `\n\n# gitStatus\nThis is the git status of the working directory at the start of the conversation.\nCurrent branch: ${branch}\n\nStatus:\n${status || "(clean)"}\n\nRecent commits:\n${log}`;
}

/**
 * Appended to Claude Code's own system prompt. With excludeDynamicSections, claude moves its
 * machine-specific sections (its cwd, git status, memory paths) out of the system prompt; this
 * supplies the local ones in their place.
 */
export async function environment(cwd: string, addDirs: string[] = []): Promise<string> {
  const [gitStatus, claudeMd] = await Promise.all([git(cwd), memory(cwd)]);
  const extra = addDirs.length ? `\n - Additional working directories: ${addDirs.join(", ")}` : "";
  return `# Environment (cc-remote)
This session runs through cc-remote. Use ${LOCAL.map((name) => PREFIX + name).join(", ")} for ALL project files, skill references/scripts and development commands: they execute on the user's machine. Use the local working directory below for this work.
Auto memory is the exception: it belongs entirely to remote Claude. Keep the native auto-memory directory and instructions provided by Claude; use the unprefixed native Read, Write, Edit, Glob and Grep there. Never substitute a local ~/.claude/projects/.../memory path. Native Bash is available for simple memory-only ls/cat/mkdir/rm/rmdir/touch/cp/mv commands with absolute memory paths; split mixed commands. No memory is synchronized by cc-remote.
Local user/project skill packages have been synchronized before this session. Invoke the native Skill tool normally; when reading their references or running their scripts, use the local MCP tools above. Absolute synchronized skill paths are translated automatically. The host's memory paths remain remote.
 - Working directory: ${cwd}${extra}
 - Is a git repository: ${gitStatus ? "yes" : "no"}
 - Platform: ${process.platform}
 - OS version: ${type()} ${release()}
 - Shell: ${WINDOWS ? "PowerShell" : "bash"}${gitStatus}${claudeMd}`;
}
