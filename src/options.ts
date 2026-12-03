import type { HookCallbackMatcher, Options } from "@anthropic-ai/claude-agent-sdk";
import { bridgeAll } from "./bridge";
import { localMcpServers } from "./mcp";
import { LOCAL, PREFIX, READS, REMOVED, widenMatcher } from "./names";
import { environment } from "./prompt";
import { localInput, NATIVE, nativeMemoryHook } from "./routing";
import { syncSkills, type RemotePaths } from "./skills";
import { mirror } from "./sessions";
import { spawner } from "./ssh";
import { localTools } from "./tools";

type SystemPrompt = Options["systemPrompt"];

/** claude's default prompt, without the sections it writes about its own (host) machine, plus ours. */
function withEnvironment(prompt: SystemPrompt, env: string): SystemPrompt {
  const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("\n\n");
  if (prompt === undefined) return { type: "preset", preset: "claude_code", excludeDynamicSections: true, append: env };
  if (typeof prompt === "string") return join(prompt, env);
  if (Array.isArray(prompt)) return [...prompt, env];
  if (prompt.type === "preset") return { ...prompt, excludeDynamicSections: true, append: join(prompt.append, env) };
  return { ...prompt, prompt: Array.isArray(prompt.prompt) ? [...prompt.prompt, env] : join(prompt.prompt, env) };
}

function widenHooks(hooks: Options["hooks"], paths: RemotePaths, cwd: string): Options["hooks"] {
  if (!hooks) return hooks;
  return Object.fromEntries(
    Object.entries(hooks).map(([event, matchers]) => [
      event,
      (matchers as HookCallbackMatcher[]).map((m) => ({
        ...m, matcher: widenMatcher(m.matcher),
        hooks: m.hooks.map((hook) => async (input, id, context) => {
          if (!("tool_name" in input)) return hook(input, id, context);
          // ACP previews read local files. Native memory is owned by the host's hooks/permissions.
          if (NATIVE.includes(input.tool_name)) return {};
          if (!input.tool_name.startsWith(PREFIX)) return hook(input, id, context);
          const name = input.tool_name.slice(PREFIX.length);
          const mapped = { ...input, cwd, tool_name: name, ...("tool_input" in input
            ? { tool_input: localInput(name, input.tool_input as Record<string, unknown>, paths, cwd) } : {}) };
          return hook(mapped, id, context);
        }),
      })),
    ]),
  );
}

/**
 * claude-agent-acp builds the options of every session's query(); this moves the session to the
 * host. claude runs there over ssh, while its file and shell tools, and the MCP servers of the ACP
 * client and of the local Claude Code config, run here in the session's directory.
 */
export function remote(host: string) {
  return async (options: Options): Promise<Options> => {
    const cwd = options.cwd ?? process.cwd();
    console.error("cc-remote: checking local skill packages for synchronization");
    // Extra directories are local paths; the host has none of them. They go in the prompt instead.
    const [env, local, paths] = await Promise.all([
      environment(cwd, options.additionalDirectories ?? []), localMcpServers(cwd),
      syncSkills(host, cwd, undefined, options.abortController?.signal),
    ]);
    const hooks = widenHooks(options.hooks, paths, cwd);
    console.error(`cc-remote: skills ready (${paths.skills.length} entries, ${paths.changed} changes)`);
    return {
      ...options,
      pathToClaudeCodeExecutable: "claude",
      spawnClaudeCodeProcess: spawner(host, cwd, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }, paths),
      additionalDirectories: [],
      systemPrompt: withEnvironment(options.systemPrompt, env),
      // The client's servers win over the config's: it chose them for this session.
      mcpServers: { ...bridgeAll({ ...local, ...options.mcpServers }, cwd, options.abortController?.signal), cc: localTools(cwd, paths) },
      toolAliases: { ...options.toolAliases, ...Object.fromEntries(LOCAL.filter((t) => !NATIVE.includes(t)).map((t) => [t, PREFIX + t])) },
      disallowedTools: [...(options.disallowedTools ?? []), ...REMOVED.filter((t) => !NATIVE.includes(t))],
      // claude asks before any MCP tool; it never asks before its own reads.
      allowedTools: [...(options.allowedTools ?? []), ...READS.map((t) => PREFIX + t)],
      hooks: { ...hooks, PreToolUse: [{ hooks: [nativeMemoryHook(paths, cwd)] }, ...(hooks?.PreToolUse ?? [])] },
      ...(options.persistSession === false ? {} : { sessionStore: mirror }),
    };
  };
}
