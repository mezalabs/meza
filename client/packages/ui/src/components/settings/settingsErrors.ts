/**
 * Turn a failed settings call into a sentence a person can act on.
 *
 * The core API wrappers already map Connect error codes to readable text and
 * throw `new Error(text, { cause })`. Many screens threw that away and showed
 * "Failed to save". This keeps the mapped text and, for raw Connect errors
 * (duck-typed: the ui package doesn't depend on @connectrpc/connect), maps
 * the code the same way. Anything else gets `fallback`.
 */
export function settingsErrorMessage(err: unknown, fallback: string): string {
  const code = connectCode(err);
  if (code !== undefined) return CODE_MESSAGES[code] ?? fallback;
  if (err instanceof Error && err.cause !== undefined && err.message) {
    return sentence(err.message);
  }
  if (err instanceof TypeError) return OFFLINE;
  return fallback;
}

const OFFLINE = "Couldn't reach Meza. Check your connection and try again.";

// Connect error codes (connectrpc.com/connect Code enum).
const CODE_MESSAGES: Record<number, string> = {
  4: 'This is taking too long. Try again in a moment.',
  5: 'This no longer exists. It may have been removed already.',
  7: "You don't have permission to do this.",
  8: 'Limit reached. Remove something or try again later.',
  14: OFFLINE,
  16: 'Your session has expired. Sign in again.',
};

function connectCode(err: unknown): number | undefined {
  if (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: unknown }).name === 'ConnectError' &&
    typeof (err as { code?: unknown }).code === 'number'
  ) {
    return (err as { code: number }).code;
  }
  return undefined;
}

function sentence(text: string): string {
  const t = text.trim();
  if (t === 'You do not have access') return CODE_MESSAGES[7];
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

/**
 * Explain why the browser or OS refused the microphone, with the next step.
 * `name` is a DOMException name from getUserMedia.
 */
export function microphoneErrorMessage(name: string | undefined): string {
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Meza isn’t allowed to use your microphone. Allow access in your browser or system settings, then try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone found. Plug one in or pick another input device.';
    case 'NotReadableError':
    case 'AbortError':
      return 'Your microphone is busy in another app. Close it there and try again.';
    default:
      return 'Couldn’t start your microphone. Check it’s connected and try again.';
  }
}
