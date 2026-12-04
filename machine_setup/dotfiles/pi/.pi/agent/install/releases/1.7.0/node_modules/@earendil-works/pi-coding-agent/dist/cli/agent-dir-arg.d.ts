/**
 * `--agent-dir <dir>`, the command-line form of PI_CODING_AGENT_DIR. The flag is applied by setting the variable,
 * because pi, extensions (through the exported `getAgentDir()`) and child processes all read the agent dir from it.
 * main() applies it after all modules loaded: never cache the agent dir at module load (see config.ts).
 */
/** The arguments without `--agent-dir <dir>`, and the directory it named (the last one wins). */
export type AgentDirArg = {
    kind: "ok";
    args: string[];
    agentDir: string | undefined;
} | {
    kind: "error";
    message: string;
};
/**
 * Take `--agent-dir <dir>` out of the arguments and set PI_CODING_AGENT_DIR to it, as an absolute path so the resume
 * command pi reports does not depend on the directory it runs in. Arguments after `--` are messages.
 */
export declare function applyAgentDirArg(args: string[]): AgentDirArg;
//# sourceMappingURL=agent-dir-arg.d.ts.map