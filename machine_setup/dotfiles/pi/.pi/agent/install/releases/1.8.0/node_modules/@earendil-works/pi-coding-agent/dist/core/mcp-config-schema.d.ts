/**
 * Source of the published `mcp.json` schema (https://pi.dev/schemas/mcp.schema.json).
 *
 * The shared `mcpServers` fields come from pi-mcp's `config-schema`, the owner of that shape. This
 * file re-annotates some of them with pi's behavior (`${NAME}` and `!cmd` values, the session working
 * directory, pi's OAuth defaults) while keeping pi-mcp's validation keywords, adds pi's fields
 * (`exposure`, `toolExposure`, `auth`, `autoEnableCodemode`, project overrides), and assembles the
 * published document. pi's configuration types (`mcp-servers.ts`) derive from it. Runtime validation
 * stays in `mcp-servers.ts` and pi-mcp, which keep unknown fields for forward compatibility; the
 * published schema rejects them so editors flag mistyped keys. `test/config-schemas.test.ts` pins
 * agreement with the runtime validators. Known, intentional differences:
 *
 * - Cross-field rules stay prose in descriptions: bare override entries and `auth` being limited to
 *   one file, `auth` requiring https except on loopback hosts, `cimd` restrictions, and matching
 *   `callbackPort` and `callbackUrl` ports.
 * - URL patterns approximate the runtime's WHATWG URL parser: they accept canonical spellings only
 *   (lowercase scheme and loopback host, `//`, no whitespace), so `HTTPS://`, `http:host` or
 *   `http://LOCALHOST/cb` are flagged though they load, and they do not catch every malformed URL
 *   (such as an out-of-range port) that the runtime rejects.
 * - An entry with both `url` and `command` is flagged, although the runtime connects it over HTTP
 *   and keeps `command` as an unknown field.
 * - Server names that differ only in `-` and `_` collide at load time, which a schema cannot see.
 */
import { type Schema, type Static } from "@earendil-works/pi-schema";
import { Type } from "typebox";
declare const mcpOAuthJson: Schema<{
    clientId?: string | undefined;
    callbackPort?: number | undefined;
    callbackUrl?: string | undefined;
    scope?: string | undefined;
    authServerMetadataUrl?: string | undefined;
    clientSecret?: string | undefined;
    clientName?: string | undefined;
    clientRegistration?: "auto" | "cimd" | "dcr" | undefined;
}>;
declare const mcpStdioServerJson: Schema<{
    enabled?: boolean | undefined;
    protocol?: "2026-07-28" | "auto" | undefined;
    type?: "stdio" | undefined;
    args?: string[] | undefined;
    description?: string | undefined;
    timeout?: number | undefined;
    exposure?: string | undefined;
    toolExposure?: Record<string, string> | undefined;
    command: string;
    env?: Record<string, string> | undefined;
    cwd?: string | undefined;
}>;
declare const mcpHttpServerJson: Schema<{
    enabled?: boolean | undefined;
    protocol?: "2026-07-28" | "auto" | undefined;
    type?: "http" | "streamable-http" | undefined;
    url: string;
    description?: string | undefined;
    timeout?: number | undefined;
    exposure?: string | undefined;
    toolExposure?: Record<string, string> | undefined;
    headers?: Record<string, string> | undefined;
    oauth?: {
        clientId?: string | undefined;
        callbackPort?: number | undefined;
        callbackUrl?: string | undefined;
        scope?: string | undefined;
        authServerMetadataUrl?: string | undefined;
        clientSecret?: string | undefined;
        clientName?: string | undefined;
        clientRegistration?: "auto" | "cimd" | "dcr" | undefined;
    } | undefined;
    auth?: {
        provider: string;
    } | undefined;
}>;
/** The schema's type of a stdio server entry; `mcp-servers.ts` narrows its exposures to validated values. */
export type McpStdioServerEntry = Static<typeof mcpStdioServerJson>;
/** The schema's type of an HTTP server entry; `mcp-servers.ts` narrows its exposures to validated values. */
export type McpHttpServerEntry = Static<typeof mcpHttpServerJson>;
/** OAuth client settings for servers that do not support dynamic client registration. */
export type McpOAuthConfig = Static<typeof mcpOAuthJson>;
export declare const McpExposureSchema: Type.TUnsafe<unknown>;
export declare const McpOAuthSchema: Type.TUnsafe<unknown>;
export declare const McpConfigSchema: Type.TUnsafe<unknown>;
export {};
//# sourceMappingURL=mcp-config-schema.d.ts.map