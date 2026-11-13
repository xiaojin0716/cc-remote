import { afterAll, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rsyncChanges, syncSkills } from "../src/skills";
import { quote } from "../src/ssh";

const dir = mkdtempSync(join(tmpdir(), "cc-skills-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("checksum-equal timestamp differences do not cause another backup/transfer", () => {
  const real = [">fc......|push/SKILL.md", ".f...p...|push/scripts/run.sh", "*deleting|push/old.md"];
  expect(rsyncChanges([".f..t....|push/references/workflow.md", ".d..t......|push/", ".f.......|push/same.md", ...real.slice(0, 2), "*deleting push/old.md"].join("\n"))).toEqual(real);
});

test("syncs complete symlink packages incrementally, preserves unrelated remote skills and backs up changes", async () => {
  const local = join(dir, "local"), remote = join(dir, "remote"), project = join(local, "project");
  const source = join(local, ".agents/skills/push");
  const target = join(remote, ".claude/skills/push");
  mkdirSync(join(local, ".claude/skills"), { recursive: true });
  mkdirSync(project, { recursive: true });
  expect(Bun.spawnSync(["git", "init", "-q", project]).exitCode).toBe(0);
  const nested = join(project, "packages/api");
  mkdirSync(nested, { recursive: true });
  await Bun.write(join(source, "SKILL.md"), "new skill\n");
  await Bun.write(join(source, "references/workflow.md"), "complete reference\n");
  await Bun.write(join(source, "scripts/run.sh"), "#!/bin/sh\nprintf local-script");
  chmodSync(join(source, "scripts/run.sh"), 0o755);
  symlinkSync(source, join(local, ".claude/skills/push"));
  await Bun.write(join(local, ".agents/skills/unselected/SKILL.md"), "do not sync");
  await Bun.write(join(project, ".claude/skills/project-skill/SKILL.md"), "project only");
  await Bun.write(join(target, "SKILL.md"), "old remote skill\n");
  await Bun.write(join(target, "obsolete.md"), "old reference");
  await Bun.write(join(remote, ".claude/skills/remote-only/SKILL.md"), "leave alone");
  await Bun.write(join(remote, ".claude/settings.json"), '{"autoMemoryDirectory":"/remote-memory"}');
  const fakeSsh = join(dir, "fake-ssh");
  await Bun.write(fakeSsh, `#!/bin/sh\nexport HOME=${quote(remote)}\nunset CLAUDE_CONFIG_DIR\n[ "$1" = -T ] && shift\nshift\nexec sh -c "$*"\n`);
  chmodSync(fakeSsh, 0o755);
  const old = process.env.CC_REMOTE_SSH;
  process.env.CC_REMOTE_SSH = fakeSsh;
  try {
    const first = await syncSkills("fake", project, local);
    expect(await Bun.file(join(target, "references/workflow.md")).text()).toBe("complete reference\n");
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(target, "scripts/run.sh")).mode & 0o111).not.toBe(0);
    expect(await Bun.file(join(target, "obsolete.md")).exists()).toBe(false);
    expect(await Bun.file(join(remote, ".claude/skills/remote-only/SKILL.md")).text()).toBe("leave alone");
    expect(await Bun.file(join(remote, ".claude/skills/unselected/SKILL.md")).exists()).toBe(false);
    expect(await Bun.file(join(first.remoteCwd, ".claude/skills/project-skill/SKILL.md")).text()).toBe("project only");
    expect(await Bun.file(join(remote, ".claude/settings.json")).text()).toBe('{"autoMemoryDirectory":"/remote-memory"}');
    expect(first.memoryDirs).toContain("/remote-memory");
    expect(first.changed).toBeGreaterThan(0);
    const backups = [...new Bun.Glob("**/SKILL.md").scanSync({ cwd: join(remote, ".cc-remote/skill-backups") })];
    expect(backups.length).toBeGreaterThan(0);
    expect(await Bun.file(join(remote, ".cc-remote/skill-backups", backups[0]!)).text()).toBe("old remote skill\n");
    expect(await Bun.file(join(remote, ".cc-remote/skill-backups", backups[0]!.replace(/SKILL.md$/, "obsolete.md"))).text()).toBe("old reference");
    const second = await syncSkills("fake", project, local);
    expect(second.changed).toBe(0);
    expect([...new Bun.Glob("**/SKILL.md").scanSync({ cwd: join(remote, ".cc-remote/skill-backups") })]).toEqual(backups);
    const prepared = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/prepare-remote.ts")], {
      env: { ...process.env, HOME: local, CC_TEST_CWD: project, CC_TEST_REMOTE: remote }, stdout: "pipe", stderr: "pipe",
    });
    const [preparedOut, preparedErr, preparedCode] = await Promise.all([
      new Response(prepared.stdout).text(), new Response(prepared.stderr).text(), prepared.exited,
    ]);
    expect(preparedErr).toContain("skills ready");
    expect(preparedCode).toBe(0);
    expect(preparedOut).toContain("without starting Claude");
    const child = await syncSkills("fake", nested, local);
    expect(child.skills.some(([from]) => from === join(first.remoteCwd, ".claude/skills/project-skill"))).toBe(true);
    rmSync(join(source, "references/workflow.md"));
    await syncSkills("fake", project, local);
    expect(await Bun.file(join(target, "references/workflow.md")).exists()).toBe(false);
    const deletedReferences = [...new Bun.Glob("**/references/workflow.md").scanSync({ cwd: join(remote, ".cc-remote/skill-backups") })];
    expect(deletedReferences.length).toBe(1);
    rmSync(join(local, ".claude/skills/push"));
    await syncSkills("fake", project, local);
    expect(await Bun.file(join(target, "SKILL.md")).exists()).toBe(false);
    expect(await Bun.file(join(remote, ".claude/skills/remote-only/SKILL.md")).text()).toBe("leave alone");
  } finally {
    if (old === undefined) delete process.env.CC_REMOTE_SSH; else process.env.CC_REMOTE_SSH = old;
  }
}, 30_000);
