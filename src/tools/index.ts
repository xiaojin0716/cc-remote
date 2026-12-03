import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { WINDOWS } from "../platform";
import { localInput, localMemoryError } from "../routing";
import type { RemotePaths } from "../skills";
import { bash } from "./bash";
import { edit } from "./edit";
import { glob } from "./glob";
import { grep } from "./grep";
import { notebookEdit } from "./notebook";
import { powershell } from "./powershell";
import { read } from "./read";
import { write } from "./write";
import { err, workspace } from "./util";

export { killAll } from "./shell";

const shell = WINDOWS ? powershell : bash;

/**
 * One per session, since each session has its own directory. It runs in this process; claude
 * reaches it through the SDK's control channel over ssh. The timeout covers the shell's 10-minute
 * maximum plus margin.
 */
export function localTools(root: string, paths?: RemotePaths) {
  const ws = workspace(root);
  return createSdkMcpServer({
    name: "cc",
    version: "1.0.0",
    alwaysLoad: true,
    timeout: 660_000,
    tools: [read, write, edit, shell, glob, grep, notebookEdit].map((make) => {
      const t = make(ws);
      if (!paths) return t;
      const handler = t.handler as (input: Record<string, unknown>, extra: any) => Promise<any>;
      return { ...t, handler: async (input: Record<string, unknown>, extra: any) => {
        const error = localMemoryError(t.name, input, paths, root);
        return error ? err(error) : handler(localInput(t.name, input, paths, root), extra);
      } };
    }),
  });
}
