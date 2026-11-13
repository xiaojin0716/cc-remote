import { createHash, randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { dirname, join, posix } from "node:path";
import { hostDir, quote, rsh } from "./ssh";

export type RemotePaths = {
  remoteHome: string;
  remoteConfig: string;
  remoteCwd: string;
  memoryDirs: string[];
  /** Remote skill directory -> local entry directory (symlinks remain local). */
  skills: [string, string][];
};

async function run(argv: string[], signal?: AbortSignal): Promise<string> {
  const start = Date.now();
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", signal });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) throw new Error(`Skill synchronization failed (${argv[0]}, exit ${code}): ${stderr.trim()}`);
  if (Bun.env.CC_REMOTE_SYNC_DEBUG) console.error(`skill-sync ${argv[0]}${argv.includes("--dry-run") ? " check" : ""}: ${Date.now() - start}ms`);
  return stdout;
}

const ssh = (host: string, command: string, signal?: AbortSignal) => run([...rsh(), "-T", host, command], signal);

/** Checksums prove content equality; timestamp-only differences need neither backup nor transfer. */
export function rsyncChanges(output: string): string[] {
  // Older rsync ignores --out-format for deletions.
  return output.split("\n").map((line) => line.replace(/^\*deleting\s+/, "*deleting|")).filter((line) => {
    const split = line.indexOf("|");
    return split >= 0 && !/^\.[fd]\.\.[t.]\.+$/.test(line.slice(0, split));
  });
}

/** Read only host paths/settings; never invokes Claude or changes its memory configuration. */
async function hostPaths(host: string, cwd: string, signal?: AbortSignal): Promise<RemotePaths> {
  const remoteProject = `"$HOME"/${quote(hostDir(cwd))}`;
  const output = await ssh(host, `printf '%s\\0' "$HOME" "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
for file in "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" ${remoteProject}/.claude/settings.local.json /etc/claude-code/managed-settings.json '/Library/Application Support/ClaudeCode/managed-settings.json'; do
  if [ -f "$file" ]; then cat "$file" || exit; fi
  printf '\\0'
done`, signal);
  const [remoteHome, remoteConfig, ...settings] = output.split("\0");
  if (!remoteHome?.startsWith("/") || !remoteConfig?.startsWith("/")) throw new Error("SSH did not return absolute home/config paths");
  let memory: string | undefined;
  for (const json of settings.filter(Boolean)) {
    const value = JSON.parse(json).autoMemoryDirectory;
    if (typeof value === "string") memory = value;
  }
  const memoryDirs = memory ? [memory.replace(/^~(?=\/|$)/, remoteHome)] : [];
  return { remoteHome, remoteConfig, remoteCwd: posix.join(remoteHome, hostDir(cwd)), memoryDirs, skills: [] };
}

/** Match native startup scope: user skills, then ancestors up to the repository root. */
async function roots(cwd: string, localHome: string): Promise<string[]> {
  const git = Bun.spawn(["git", "-C", cwd, "rev-parse", "--show-prefix"], { stdout: "pipe", stderr: "ignore" });
  const prefix = (await new Response(git.stdout).text()).trim();
  const depth = await git.exited === 0 ? prefix.split("/").filter(Boolean).length : 0;
  const dirs: string[] = [];
  let dir = cwd;
  for (let i = 0; i <= depth; i++, dir = dirname(dir)) {
    dirs.unshift(join(dir, ".claude/skills"));
  }
  return [...new Set([join(localHome, ".claude/skills"), ...dirs])];
}

async function entries(root: string): Promise<string[]> {
  if (!await Bun.file(root).stat().then((s) => s.isDirectory()).catch(() => false)) return [];
  const names = new Set<string>();
  for await (const file of new Bun.Glob("**/SKILL.md").scan({ cwd: root, followSymlinks: true, throwErrorOnBrokenSymlink: true, dot: true })) {
    const name = file.split("/")[0]!;
    if (name === "SKILL.md" || name.startsWith(".") || name.toLowerCase() === "synced") continue;
    if (/[\r\n*?\[\]\\]/.test(name)) throw new Error(`Unsupported skill directory name: ${name}`);
    names.add(name);
  }
  return [...names].sort();
}

/** Each destination has its own manifest. Only packages previously synced by us may be removed. */
async function syncRoot(host: string, source: string, target: string, state: string, backup: string, signal?: AbortSignal) {
  const names = await entries(source);
  const manifest = posix.join(state, "entries");
  const previous = (await ssh(host, `mkdir -p ${quote(target)} ${quote(state)} && if [ -f ${quote(manifest)} ]; then cat ${quote(manifest)}; fi`, signal))
    .split("\n").filter(Boolean);
  const removed = previous.filter((name) => !names.includes(name));
  for (const name of removed) {
    if (name === "." || name === ".." || /[\/\r\n]/.test(name)) throw new Error(`Invalid skill sync manifest: ${manifest}`);
  }
  if (removed.length) {
    const commands = removed.map((name) => {
      const from = quote(posix.join(target, name));
      return `if [ -e ${from} ] || [ -L ${from} ]; then mv ${from} ${quote(posix.join(backup, name))}; fi`;
    });
    await ssh(host, `set -e; mkdir -p ${quote(backup)}; ${commands.join("; ")}`, signal);
  }
  let changed = removed.length;
  if (names.length) {
    // Excluded top-level names are protected from --delete. -L sends actual symlink contents;
    // -c catches edits with the same size/timestamp, while unchanged files transfer no payload.
    const args = [
      "rsync", "-rltpLc", "--delete", "--itemize-changes", "--out-format=%i|%n",
      "--exclude=.git", "--exclude=__pycache__", "--exclude=*.pyc", "--exclude=.DS_Store",
      ...names.map((name) => `--include=/${name}/***`), "--exclude=/*",
      "-e", rsh().map(quote).join(" "), "--", `${source}/`, `${host}:${quote(target)}/`,
    ];
    // macOS openrsync silently retains deleted files when --backup is combined with --delete.
    // Preview first, copy only affected old files, then run the same transfer without --backup.
    const preview = rsyncChanges(await run([args[0]!, "--dry-run", ...args.slice(1)], signal));
    const old = preview.flatMap((line) => {
      const split = line.indexOf("|");
      if (split < 0 || (line[1] === "d" && !line.startsWith("*deleting"))) return [];
      const name = line.slice(split + 1).replace(/\/$/, "");
      if (!name || name === ".") return [];
      if (posix.isAbsolute(name) || name.split("/").includes("..") || /\\#[0-7]{3}/.test(name)) throw new Error(`Unsupported rsync path: ${name}`);
      return [name];
    });
    if (old.length) {
      const unique = old.filter((name) => !old.some((parent) => name.startsWith(`${parent}/`)));
      await ssh(host, `set -e
skill_target=${quote(target)}
skill_backup=${quote(backup)}
for name in ${unique.map(quote).join(" ")}; do
  from="$skill_target/$name"; to="$skill_backup/$name"
  if [ -e "$from" ] || [ -L "$from" ]; then mkdir -p "$(dirname "$to")"; cp -pPR "$from" "$to"; fi
done`, signal);
    }
    const output = preview.length ? await run(args, signal) : "";
    changed += rsyncChanges(output).length;
  }
  if (names.join("\n") !== previous.join("\n")) {
    const contents = names.length ? `printf '%s\\n' ${names.map(quote).join(" ")}` : "printf ''";
    const temp = `${manifest}.${randomUUID()}.tmp`;
    await ssh(host, `${contents} >${quote(temp)} && mv ${quote(temp)} ${quote(manifest)}`, signal);
  }
  return { names, changed };
}

/** Complete before starting the session: Skill discovery must see the same package as local tools. */
export async function syncSkills(host: string, cwd: string, localHome = homedir(), signal?: AbortSignal) {
  const paths = await hostPaths(host, cwd, signal);
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  let changed = 0;
  for (const source of await roots(cwd, localHome)) {
    const user = source === join(localHome, ".claude/skills");
    const project = dirname(dirname(source));
    const target = user ? posix.join(paths.remoteConfig, "skills") : posix.join(paths.remoteHome, hostDir(project), ".claude/skills");
    const key = createHash("sha256").update(source).digest("hex").slice(0, 16);
    const state = posix.join(paths.remoteHome, ".cc-remote/skill-sync", hostname(), key);
    const backup = posix.join(paths.remoteHome, ".cc-remote/skill-backups", id, key);
    const result = await syncRoot(host, source, target, state, backup, signal);
    changed += result.changed;
    for (const name of result.names) paths.skills.push([posix.join(target, name), join(source, name)]);
  }
  return { ...paths, changed };
}
