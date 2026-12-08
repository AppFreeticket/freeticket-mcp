/**
 * The server's own version: sent in `initialize` (serverInfo), in the
 * X-FT-Server-Version header and in the telemetry events. Kept equal to
 * package.json by src/plugin.test.ts. Its own module so src/api.ts can read it
 * without importing src/server.ts (which imports api.ts).
 */
export const VERSION = "0.25.0";
