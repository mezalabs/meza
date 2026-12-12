/**
 * Turns webhook delivery log entries into what the settings page shows. Pure,
 * so it can be tested in node: the components map icon keys to icons.
 *
 * A delivery's summary is the server's one-line log text. GitHub deliveries
 * carry "event[.action] · detail · …" (see github_webhook_format.go); generic
 * ones carry the start of the JSON body; tests carry a fixed string.
 */

export type Outcome = 'posted' | 'ignored' | 'failed' | 'test';
export type Source = 'github' | 'generic';

export type IconKey =
  | 'commit'
  | 'pullRequest'
  | 'issue'
  | 'comment'
  | 'tag'
  | 'workflow'
  | 'branch'
  | 'star'
  | 'connected'
  | 'test'
  | 'skipped'
  | 'failed'
  | 'message';

export interface DeliveryView {
  outcome: Outcome;
  /** The error code of a failed delivery, e.g. invalid_signature. */
  code: string;
  summary: string;
}

export interface Described {
  icon: IconKey;
  title: string;
  /** One line under the title. */
  detail?: string;
  /** What to do about it, or why it was skipped; shown when expanded. */
  hint?: string;
}

/** The server's summary for a test sent with SendTestWebhookMessage. */
export const TEST_SUMMARY = 'test · sent from settings';

const FAILURES: Record<
  string,
  { title: string; detail: string; hint?: string }
> = {
  invalid_signature: {
    title: 'Signature didn’t match',
    detail: 'GitHub signed this with a different secret than the webhook’s.',
    hint: 'Generate a new secret and paste it into the webhook’s Secret field in GitHub, or remove the secret.',
  },
  signature_required: {
    title: 'Unsigned post refused',
    detail:
      'This webhook has a signing secret, so it only takes signed deliveries to its GitHub URL.',
    hint: 'Send it to the GitHub URL, signed, or remove the secret in Settings.',
  },
  invalid_token: {
    title: 'Old or wrong URL',
    detail: 'Something posted with a token this webhook no longer accepts.',
    hint: 'Update the sender with the current URL, or generate a new one.',
  },
  invalid_payload: {
    title: 'Payload not understood',
    detail: 'The body needs a “content” string or at least one embed.',
    hint: 'Map the sender’s fields to “content” or “embeds”.',
  },
  rate_limited: {
    title: 'Dropped: rate limit',
    detail: 'More than 30 messages a minute. The sender should slow down.',
  },
  payload_too_large: {
    title: 'Payload too large',
    detail: 'The body was over the size limit and was not read.',
  },
  internal_error: {
    title: 'Meza couldn’t post it',
    detail: 'Something failed on the server, not in the request.',
    hint: 'The sender can retry it. If it keeps happening, check the chat service logs.',
  },
};

const EVENT_NAMES: Record<string, string> = {
  check_run: 'Check run',
  check_suite: 'Check suite',
  workflow_run: 'Workflow run',
  workflow_job: 'Workflow job',
  pull_request: 'Pull request',
  pull_request_review: 'Review',
  pull_request_review_comment: 'Review comment',
  issues: 'Issue',
  issue_comment: 'Comment',
  push: 'Push',
  release: 'Release',
  create: 'Create',
  delete: 'Delete',
  star: 'Star',
  watch: 'Watch',
  fork: 'Fork',
  status: 'Commit status',
  deployment: 'Deployment',
  deployment_status: 'Deployment status',
};

/** "check_run" → "Check run", "issues" + "labeled" → "Issue labeled". */
export function prettyEvent(event: string, action?: string): string {
  const spaced = event.replaceAll('_', ' ');
  const name =
    EVENT_NAMES[event] ?? spaced.charAt(0).toUpperCase() + spaced.slice(1);
  return action ? `${name} ${action.replaceAll('_', ' ')}` : name;
}

/** Splits "pull_request.opened · #341" into its parts. */
function parseSummary(summary: string) {
  const [head = '', ...rest] = summary.split(' · ');
  const dot = head.indexOf('.');
  return {
    event: dot < 0 ? head : head.slice(0, dot),
    action: dot < 0 ? undefined : head.slice(dot + 1),
    rest,
  };
}

/** Whether a summary is GitHub's "event[.action] · …" form, not a JSON body. */
function isEventSummary(summary: string): boolean {
  return /^[a-z_]+(\.[a-z_]+)?( · |$)/.test(summary);
}

/**
 * The text a generic delivery posted, from the start of its JSON body. The
 * body may be cut off mid-way, so it falls back to a lenient match.
 */
export function genericMessageText(body: string): string | undefined {
  try {
    const v = JSON.parse(body) as {
      content?: unknown;
      embeds?: { title?: unknown; description?: unknown }[];
    };
    if (typeof v.content === 'string' && v.content.trim())
      return firstLine(v.content);
    const e = Array.isArray(v.embeds) ? v.embeds[0] : undefined;
    if (e && typeof e.title === 'string' && e.title.trim())
      return firstLine(e.title);
    if (e && typeof e.description === 'string' && e.description.trim())
      return firstLine(e.description);
    return undefined;
  } catch {
    const m = body.match(/"(?:content|title)"\s*:\s*"((?:[^"\\]|\\.)*)/);
    if (!m) return undefined;
    let s = m[1];
    try {
      s = JSON.parse(`"${s}"`);
    } catch {
      // A truncated escape; show it raw.
    }
    return s.trim() ? firstLine(s) : undefined;
  }
}

function firstLine(s: string): string {
  return s.trim().split('\n')[0];
}

function describeFailure(d: DeliveryView): Described {
  const f = FAILURES[d.code];
  if (f) return { icon: 'failed', ...f };
  return {
    icon: 'failed',
    title: 'Failed',
    detail: d.code ? `Error: ${d.code}` : 'Unknown error',
  };
}

function describeIgnored(summary: string): Described {
  const { event, action, rest } = parseSummary(summary);
  const why = rest.join(' · ').match(/\((.+)\)$/)?.[1];
  let hint = 'Meza doesn’t post this event. GitHub still sees a success.';
  if (why && (event === 'workflow_run' || event === 'check_suite'))
    hint = `Only failures are posted; this one ended “${why}”.`;
  else if (why) hint = `Not posted: ${why}.`;
  return {
    icon: 'skipped',
    title: `${prettyEvent(event, action)} · not posted`,
    hint,
  };
}

function describePosted(summary: string): Described {
  if (!isEventSummary(summary)) {
    const text = genericMessageText(summary);
    return { icon: 'message', title: text ?? 'Message posted' };
  }
  const { event, action, rest } = parseSummary(summary);
  const tail = rest.join(' · ');
  switch (event) {
    case 'push': {
      const [branch, count, forced] = rest;
      return {
        icon: 'commit',
        title: `Pushed ${count ?? 'commits'} to ${branch ?? 'a branch'}${forced === 'forced' ? ' (force)' : ''}`,
      };
    }
    case 'pull_request':
      return { icon: 'pullRequest', title: `Pull request ${tail} ${action}` };
    case 'pull_request_review':
      if (action === 'changes_requested')
        return { icon: 'pullRequest', title: `Changes requested on ${tail}` };
      if (action === 'approved')
        return { icon: 'pullRequest', title: `Review approved on ${tail}` };
      return { icon: 'pullRequest', title: `Review on ${tail}` };
    case 'issues':
      return { icon: 'issue', title: `Issue ${tail} ${action}` };
    case 'issue_comment':
      return { icon: 'comment', title: `New comment on ${tail}` };
    case 'release':
      return { icon: 'tag', title: `Release ${tail} published` };
    case 'workflow_run':
    case 'check_suite': {
      const [branch, conclusion] = rest;
      const what = event === 'workflow_run' ? 'Workflow' : 'Check suite';
      const how =
        conclusion === 'failure'
          ? 'failed'
          : (conclusion ?? 'finished').replaceAll('_', ' ');
      return {
        icon: 'workflow',
        title: branch ? `${what} ${how} on ${branch}` : `${what} ${how}`,
      };
    }
    case 'create':
    case 'delete': {
      const [kind = 'ref', ...name] = tail.split(' ');
      const k = kind.charAt(0).toUpperCase() + kind.slice(1);
      return {
        icon: 'branch',
        title: `${k} ${name.join(' ')} ${event === 'create' ? 'created' : 'deleted'}`,
      };
    }
    case 'star':
      return { icon: 'star', title: 'Repository starred' };
    default:
      return { icon: 'message', title: prettyEvent(event, action) };
  }
}

/** The title, icon and help for one delivery. */
export function describeDelivery(d: DeliveryView): Described {
  if (d.outcome === 'failed') return describeFailure(d);
  if (d.outcome === 'test') {
    if (d.summary.startsWith('ping · ')) {
      const from = pingSource(d.summary);
      return {
        icon: 'connected',
        title: 'GitHub connected',
        detail: from ? `Ping received from ${from}.` : 'Ping received.',
      };
    }
    return {
      icon: 'test',
      title: 'Test message sent',
      detail: 'Sent from these settings.',
    };
  }
  if (d.outcome === 'ignored') return describeIgnored(d.summary);
  return describePosted(d.summary);
}

/** The repository or organization a GitHub ping came from, if it said. */
export function pingSource(summary: string): string | undefined {
  const m = summary.match(/^ping · ok · (.+)$/);
  return m?.[1];
}

/** The event name to show for a delivery, or undefined for a JSON body. */
export function deliveryEvent(summary: string): string | undefined {
  if (!isEventSummary(summary) || summary === TEST_SUMMARY) return undefined;
  return parseSummary(summary).event;
}

const RESPONSES: Record<string, string> = {
  invalid_payload: '400 Bad Request',
  invalid_signature: '401 Unauthorized',
  signature_required: '401 Unauthorized',
  invalid_token: '401 Unauthorized',
  rate_limited: '429 Too Many Requests',
  payload_too_large: '413 Content Too Large',
  internal_error: '500 Internal Server Error',
};

/** What Meza answered the sender. */
export function responseLabel(d: DeliveryView): string {
  if (d.outcome !== 'failed') return '200 OK';
  return RESPONSES[d.code] ?? 'Error';
}

export type Health = 'healthy' | 'failing' | 'waiting';

/**
 * How a webhook is doing, from its deliveries newest first: failing when the
 * newest one that wasn't skipped failed, waiting when none arrived.
 */
export function webhookHealth(ds: readonly { outcome: Outcome }[]): Health {
  const last = ds.find((d) => d.outcome !== 'ignored');
  if (!last) return ds.length ? 'healthy' : 'waiting';
  return last.outcome === 'failed' ? 'failing' : 'healthy';
}

/** How many deliveries in a row failed, newest first, not counting skipped ones. */
export function failureStreak(ds: readonly { outcome: Outcome }[]): number {
  let n = 0;
  for (const d of ds) {
    if (d.outcome === 'ignored') continue;
    if (d.outcome !== 'failed') break;
    n++;
  }
  return n;
}

export type Filter = 'all' | 'posted' | 'skipped' | 'failed';

export function matchesFilter(outcome: Outcome, f: Filter): boolean {
  switch (f) {
    case 'all':
      return true;
    case 'posted':
      return outcome === 'posted' || outcome === 'test';
    case 'skipped':
      return outcome === 'ignored';
    case 'failed':
      return outcome === 'failed';
  }
}

export function countOutcomes(ds: readonly { outcome: Outcome }[]) {
  const c = { posted: 0, skipped: 0, failed: 0 };
  for (const d of ds) {
    if (d.outcome === 'ignored') c.skipped++;
    else if (d.outcome === 'failed') c.failed++;
    else c.posted++;
  }
  return c;
}

/** "just now", "4m ago", "3h ago", "2d ago". */
export function timeAgo(ms: number, now: number): string {
  const m = Math.floor((now - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
}

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "Today", "Yesterday", or a short date, in local time. */
export function dayLabel(ms: number, now: number): string {
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / 86400000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return new Date(ms).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

/** Groups items, in order, under their local day. */
export function groupByDay<T>(
  items: readonly T[],
  timeOf: (t: T) => number,
  now: number,
): { label: string; items: T[] }[] {
  const groups: { label: string; items: T[] }[] = [];
  for (const it of items) {
    const label = dayLabel(timeOf(it), now);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.items.push(it);
    else groups.push({ label, items: [it] });
  }
  return groups;
}

/** The generic and GitHub URLs for a webhook path like /webhooks/{id}/{token}. */
export function webhookUrls(origin: string, path: string) {
  const generic = `${origin.replace(/\/$/, '')}${path}`;
  return { generic, github: `${generic}/github` };
}

export type TestResult =
  | { ok: true; messageId: string }
  | { ok: false; error: string };

/**
 * Reads the answer to a browser test POST. Anything that isn't Meza's JSON
 * means something between the browser and Meza answered instead.
 */
export function readWebhookResponse(status: number, body: string): TestResult {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return {
      ok: false,
      error: `Something other than Meza answered (HTTP ${status}). A proxy in front of the server may not forward /webhooks/.`,
    };
  }
  const o = (v ?? {}) as Record<string, unknown>;
  if (status >= 200 && status < 300 && typeof o.message_id === 'string')
    return { ok: true, messageId: o.message_id };
  if (typeof o.code === 'string') {
    const f = FAILURES[o.code];
    const msg = typeof o.message === 'string' ? o.message : '';
    return {
      ok: false,
      error: f ? `${f.title}: ${msg || f.detail}` : `${o.code}: ${msg}`,
    };
  }
  return {
    ok: false,
    error: `Something other than Meza answered (HTTP ${status}). A proxy in front of the server may not forward /webhooks/.`,
  };
}
