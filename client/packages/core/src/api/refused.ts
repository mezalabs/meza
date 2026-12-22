import { Code } from '@connectrpc/connect';

/** Answers that mean the server refused a message, so it isn't stored. */
export const REFUSED = new Set([
  Code.InvalidArgument,
  Code.NotFound,
  Code.PermissionDenied,
  Code.FailedPrecondition,
  Code.ResourceExhausted,
  Code.Unauthenticated,
]);
