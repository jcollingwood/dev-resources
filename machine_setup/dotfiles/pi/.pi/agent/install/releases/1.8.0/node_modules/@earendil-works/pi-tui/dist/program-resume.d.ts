/**
 * Program Resume Protocol (OSC 7577): a program tells the terminal which command brings it back after the
 * terminal restarts. Reports are authenticated with a token the terminal puts in the environment, so output
 * that merely passes through the terminal (`cat`, logs, `ssh`) cannot register commands.
 *
 * Spec: https://www.superlogical.com/rex/docs/build/program-resume
 */
/** The command a terminal runs to resume a program. */
export interface ProgramResumeCommand {
    /** Program and arguments. The program is a bare command name looked up on PATH, or an absolute path. */
    argv: readonly string[];
    /** Absolute working directory to resume in. */
    cwd?: string;
}
/** Who sends a report. `time` is in seconds since the Unix epoch; terminals ignore reports far from their clock. */
export interface ProgramResumeSender {
    token: string;
    pid: number;
    time: number;
}
/**
 * Remove the token from `env` and return it. A program that reports must not pass the token on: a child that
 * kept it could replace the parent's command or, if it runs with fewer rights, register one that later runs
 * with the user's full rights.
 */
export declare function takeProgramResumeToken(env?: NodeJS.ProcessEnv): string | undefined;
/**
 * Encode a report of `command`. Returns undefined when the protocol cannot carry the command (control
 * characters, a relative program or cwd, or over the limits); the caller then sends
 * {@link formatProgramResumeClear} so the terminal does not resume an older command in its place.
 */
export declare function formatProgramResume(command: ProgramResumeCommand, sender: ProgramResumeSender): string | undefined;
/** Encode a report that removes the sender's command, for example when the user quits the program. */
export declare function formatProgramResumeClear(sender: ProgramResumeSender): string;
//# sourceMappingURL=program-resume.d.ts.map