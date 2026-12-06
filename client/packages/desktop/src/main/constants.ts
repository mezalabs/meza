export const DEFAULT_SERVER_URL = 'https://api.meza.chat';

// Dev only: the Vite dev server the unpackaged app loads. scripts/ports.sh
// gives each worktree its own port and exports the origin as MEZA_WEB_ORIGIN
// (task dev:desktop passes it through); the fallback is the main checkout's.
// Packaged and DESKTOP_PROD=1 builds never read this.
export function devWebOrigin(): string {
  const fromEnv = process.env.MEZA_WEB_ORIGIN;
  if (fromEnv) {
    try {
      return new URL(fromEnv).origin;
    } catch {
      console.warn(`Ignoring invalid MEZA_WEB_ORIGIN: ${fromEnv}`);
    }
  }
  return 'http://localhost:4080';
}
