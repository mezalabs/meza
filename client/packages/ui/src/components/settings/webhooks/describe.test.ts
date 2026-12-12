import { describe, expect, it } from 'vitest';
import {
  countOutcomes,
  type DeliveryView,
  dayLabel,
  deliveryEvent,
  describeDelivery,
  failureStreak,
  genericMessageText,
  groupByDay,
  matchesFilter,
  prettyEvent,
  readWebhookResponse,
  responseLabel,
  TEST_SUMMARY,
  timeAgo,
  webhookHealth,
  webhookUrls,
} from './describe.ts';

const posted = (summary: string): DeliveryView => ({
  outcome: 'posted',
  code: '',
  summary,
});

describe('describeDelivery', () => {
  it('names GitHub events the way they read in the channel', () => {
    const cases: [string, string][] = [
      ['push · main · 3 commits', 'Pushed 3 commits to main'],
      ['push · main · 1 commit · forced', 'Pushed 1 commit to main (force)'],
      ['pull_request.opened · #341', 'Pull request #341 opened'],
      ['pull_request.merged · #336', 'Pull request #336 merged'],
      ['pull_request_review.approved · #338', 'Review approved on #338'],
      [
        'pull_request_review.changes_requested · #338',
        'Changes requested on #338',
      ],
      ['issues.opened · #340', 'Issue #340 opened'],
      ['issue_comment.created · #322', 'New comment on #322'],
      [
        'release.published · desktop-v0.4.3',
        'Release desktop-v0.4.3 published',
      ],
      ['workflow_run.completed · main · failure', 'Workflow failed on main'],
      [
        'check_suite.completed · main · timed_out',
        'Check suite timed out on main',
      ],
      ['create · branch webhook-ux', 'Branch webhook-ux created'],
      ['delete · tag v1.0', 'Tag v1.0 deleted'],
      ['star.created', 'Repository starred'],
    ];
    for (const [summary, title] of cases) {
      expect(describeDelivery(posted(summary)).title, summary).toBe(title);
    }
  });

  it('explains skipped events', () => {
    const run = describeDelivery({
      outcome: 'ignored',
      code: '',
      summary: 'workflow_run.completed · ignored (success)',
    });
    expect(run.title).toBe('Workflow run completed · not posted');
    expect(run.hint).toContain('Only failures are posted');
    expect(run.hint).toContain('success');

    const check = describeDelivery({
      outcome: 'ignored',
      code: '',
      summary: 'check_run · ignored',
    });
    expect(check.title).toBe('Check run · not posted');
    expect(check.hint).toContain('GitHub still sees a success');

    const push = describeDelivery({
      outcome: 'ignored',
      code: '',
      summary: 'push · ignored (no new commits)',
    });
    expect(push.hint).toBe('Not posted: no new commits.');
  });

  it('diagnoses failures by code', () => {
    const sig = describeDelivery({
      outcome: 'failed',
      code: 'invalid_signature',
      summary: 'push · signature missing or wrong',
    });
    expect(sig.title).toBe('Signature didn’t match');
    expect(sig.hint).toContain('new secret');

    const unsigned = describeDelivery({
      outcome: 'failed',
      code: 'signature_required',
      summary: '',
    });
    expect(unsigned.title).toBe('Unsigned post refused');
    expect(unsigned.hint).toContain('remove the secret');
    expect(
      responseLabel({
        outcome: 'failed',
        code: 'signature_required',
        summary: '',
      }),
    ).toBe('401 Unauthorized');

    expect(
      describeDelivery({
        outcome: 'failed',
        code: 'invalid_token',
        summary: '',
      }).title,
    ).toBe('Old or wrong URL');

    const unknown = describeDelivery({
      outcome: 'failed',
      code: 'teapot',
      summary: '',
    });
    expect(unknown.title).toBe('Failed');
    expect(unknown.detail).toContain('teapot');
  });

  it('shows pings and tests as tests', () => {
    const ping = describeDelivery({
      outcome: 'test',
      code: '',
      summary: 'ping · ok · mezalabs/meza',
    });
    expect(ping.title).toBe('GitHub connected');
    expect(ping.detail).toContain('mezalabs/meza');
    expect(
      describeDelivery({ outcome: 'test', code: '', summary: 'ping · ok' })
        .detail,
    ).toBe('Ping received.');
    expect(
      describeDelivery({ outcome: 'test', code: '', summary: TEST_SUMMARY })
        .title,
    ).toBe('Test message sent');
  });

  it('shows what a generic delivery posted', () => {
    expect(
      describeDelivery(posted('{"content":"Deploy finished ✅\\nmore"}')).title,
    ).toBe('Deploy finished ✅');
    expect(
      describeDelivery(posted('{"embeds":[{"title":"Disk at 81%"}]}')).title,
    ).toBe('Disk at 81%');
    expect(describeDelivery(posted('{"username":"x"}')).title).toBe(
      'Message posted',
    );
  });
});

describe('genericMessageText', () => {
  it('reads a body cut off mid-way', () => {
    expect(
      genericMessageText('{"username":"ci","content":"Build #12 fai'),
    ).toBe('Build #12 fai');
    expect(genericMessageText('{"content":"say \\"hi\\"", "x')).toBe(
      'say "hi"',
    );
    expect(genericMessageText('not json')).toBeUndefined();
  });
});

describe('prettyEvent', () => {
  it('names known and unknown events', () => {
    expect(prettyEvent('check_run')).toBe('Check run');
    expect(prettyEvent('issues', 'labeled')).toBe('Issue labeled');
    expect(prettyEvent('merge_group', 'checks_requested')).toBe(
      'Merge group checks requested',
    );
  });
});

describe('health', () => {
  const o = (...xs: DeliveryView['outcome'][]) =>
    xs.map((outcome) => ({ outcome }));

  it('looks past skipped deliveries', () => {
    expect(webhookHealth(o())).toBe('waiting');
    expect(webhookHealth(o('ignored', 'failed', 'posted'))).toBe('failing');
    expect(webhookHealth(o('ignored', 'posted', 'failed'))).toBe('healthy');
    expect(webhookHealth(o('ignored'))).toBe('healthy');
    expect(webhookHealth(o('test'))).toBe('healthy');
  });

  it('counts the failure streak', () => {
    expect(
      failureStreak(o('failed', 'ignored', 'failed', 'posted', 'failed')),
    ).toBe(2);
    expect(failureStreak(o('posted', 'failed'))).toBe(0);
  });

  it('counts and filters outcomes', () => {
    expect(countOutcomes(o('posted', 'test', 'ignored', 'failed'))).toEqual({
      posted: 2,
      skipped: 1,
      failed: 1,
    });
    expect(matchesFilter('test', 'posted')).toBe(true);
    expect(matchesFilter('ignored', 'skipped')).toBe(true);
    expect(matchesFilter('posted', 'failed')).toBe(false);
    expect(matchesFilter('failed', 'all')).toBe(true);
  });
});

describe('details', () => {
  it('labels responses and events', () => {
    expect(responseLabel(posted('x'))).toBe('200 OK');
    expect(
      responseLabel({ outcome: 'failed', code: 'rate_limited', summary: '' }),
    ).toBe('429 Too Many Requests');
    expect(deliveryEvent('pull_request.opened · #1')).toBe('pull_request');
    expect(deliveryEvent('{"content":"hi"}')).toBeUndefined();
    expect(deliveryEvent(TEST_SUMMARY)).toBeUndefined();
  });

  it('builds both URLs', () => {
    expect(webhookUrls('https://meza.chat/', '/webhooks/a/b')).toEqual({
      generic: 'https://meza.chat/webhooks/a/b',
      github: 'https://meza.chat/webhooks/a/b/github',
    });
  });
});

describe('time', () => {
  const now = new Date(2026, 11, 10, 15, 0).getTime();

  it('says how long ago', () => {
    expect(timeAgo(now - 20_000, now)).toBe('just now');
    expect(timeAgo(now - 4 * 60_000, now)).toBe('4m ago');
    expect(timeAgo(now - 3 * 3600_000, now)).toBe('3h ago');
    expect(timeAgo(now - 49 * 3600_000, now)).toBe('2d ago');
  });

  it('groups by local day', () => {
    const t = [
      now - 60_000,
      new Date(2026, 11, 10, 0, 5).getTime(),
      new Date(2026, 11, 9, 23, 55).getTime(),
      new Date(2026, 11, 7, 12).getTime(),
    ];
    const groups = groupByDay(t, (x) => x, now);
    expect(groups.map((g) => g.label).slice(0, 2)).toEqual([
      'Today',
      'Yesterday',
    ]);
    expect(groups[0].items).toHaveLength(2);
    expect(groups).toHaveLength(3);
    expect(dayLabel(t[3], now)).not.toBe('Yesterday');
  });
});

describe('readWebhookResponse', () => {
  it('accepts Meza’s success', () => {
    expect(
      readWebhookResponse(200, '{"message_id":"m1","created_at":"x"}'),
    ).toEqual({ ok: true, messageId: 'm1' });
  });

  it('explains Meza’s errors', () => {
    const r = readWebhookResponse(
      401,
      '{"code":"invalid_token","message":"invalid webhook token"}',
    );
    expect(r).toEqual({
      ok: false,
      error: 'Old or wrong URL: invalid webhook token',
    });
  });

  it('flags an answer that isn’t Meza’s', () => {
    const html = readWebhookResponse(200, '<!doctype html><html>');
    expect(html.ok).toBe(false);
    if (!html.ok) expect(html.error).toContain('other than Meza');
    expect(readWebhookResponse(404, '{"error":"nope"}').ok).toBe(false);
  });
});
