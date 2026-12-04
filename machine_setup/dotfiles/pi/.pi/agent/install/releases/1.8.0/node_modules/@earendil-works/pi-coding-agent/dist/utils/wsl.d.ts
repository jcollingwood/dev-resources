/**
 * Whether this process runs inside Windows Subsystem for Linux.
 *
 * The WSL variables are only set in shells started through `wsl.exe`. Processes started by a systemd service
 * (for example a terminal running as a user service) lack them, so the kernel release is the fallback.
 */
export declare function isWSL(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): boolean;
//# sourceMappingURL=wsl.d.ts.map