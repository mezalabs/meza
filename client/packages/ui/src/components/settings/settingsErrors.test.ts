import { describe, expect, it } from 'vitest';
import {
  microphoneErrorMessage,
  settingsErrorMessage,
} from './settingsErrors.ts';

class FakeConnectError extends Error {
  name = 'ConnectError';
  constructor(public code: number) {
    super('raw');
  }
}

describe('settingsErrorMessage', () => {
  it('maps Connect codes to sentences', () => {
    expect(settingsErrorMessage(new FakeConnectError(7), 'x')).toBe(
      "You don't have permission to do this.",
    );
    expect(settingsErrorMessage(new FakeConnectError(5), 'x')).toMatch(
      /no longer exists/,
    );
    expect(settingsErrorMessage(new FakeConnectError(14), 'x')).toMatch(
      /Couldn't reach Meza/,
    );
  });

  it('falls back for unmapped codes', () => {
    expect(
      settingsErrorMessage(new FakeConnectError(13), 'Couldn’t save.'),
    ).toBe('Couldn’t save.');
  });

  it('keeps text the core API already mapped', () => {
    const err = new Error('That name is already taken. Try another one.', {
      cause: new FakeConnectError(6),
    });
    expect(settingsErrorMessage(err, 'x')).toBe(
      'That name is already taken. Try another one.',
    );
  });

  it('rewrites the terse core permission text and ends with a period', () => {
    const denied = new Error('You do not have access', { cause: {} });
    expect(settingsErrorMessage(denied, 'x')).toBe(
      "You don't have permission to do this.",
    );
    const noStop = new Error('Not found', { cause: {} });
    expect(settingsErrorMessage(noStop, 'x')).toBe('Not found.');
  });

  it('treats fetch TypeErrors as offline and plain errors as unknown', () => {
    expect(settingsErrorMessage(new TypeError('Failed to fetch'), 'x')).toMatch(
      /connection/,
    );
    expect(settingsErrorMessage(new Error('boom'), 'fallback')).toBe(
      'fallback',
    );
    expect(settingsErrorMessage('nope', 'fallback')).toBe('fallback');
  });
});

describe('microphoneErrorMessage', () => {
  it('explains each refusal with a next step', () => {
    expect(microphoneErrorMessage('NotAllowedError')).toMatch(/Allow access/);
    expect(microphoneErrorMessage('NotFoundError')).toMatch(/No microphone/);
    expect(microphoneErrorMessage('NotReadableError')).toMatch(/another app/);
    expect(microphoneErrorMessage(undefined)).toMatch(/Couldn’t start/);
  });
});
