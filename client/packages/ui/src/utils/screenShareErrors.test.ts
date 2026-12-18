import { describe, expect, it } from 'vitest';
import {
  audioFallbackNotice,
  classifyScreenShareError,
  isAudioCaptureError,
  shouldRetryWithoutAudio,
} from './screenShareErrors.ts';

/** A DOMException-shaped error, as getDisplayMedia rejects with. */
function domError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

const ownPickerCapture = {
  phase: 'capture' as const,
  audioRequested: true,
  ownPicker: true,
};

describe('isAudioCaptureError', () => {
  it('recognises the Windows loopback failure', () => {
    const err = domError('NotReadableError', 'Could not start audio source');
    expect(isAudioCaptureError(err, ownPickerCapture)).toBe(true);
    expect(
      isAudioCaptureError(err, { ...ownPickerCapture, ownPicker: false }),
    ).toBe(true);
  });

  it("treats an unlabeled NotReadable/Abort as audio only from Meza's own picker", () => {
    for (const name of ['NotReadableError', 'AbortError']) {
      const err = domError(name, '');
      expect(isAudioCaptureError(err, ownPickerCapture)).toBe(true);
      expect(
        isAudioCaptureError(err, { ...ownPickerCapture, ownPicker: false }),
      ).toBe(false);
    }
  });

  it('does not blame audio for a video failure', () => {
    const err = domError('NotReadableError', 'Could not start video source');
    expect(isAudioCaptureError(err, ownPickerCapture)).toBe(false);
    const abort = domError('AbortError', 'Error starting screen capture');
    expect(isAudioCaptureError(abort, ownPickerCapture)).toBe(false);
  });

  it('is false when no audio was requested, or after capture', () => {
    const err = domError('NotReadableError', 'Could not start audio source');
    expect(
      isAudioCaptureError(err, { ...ownPickerCapture, audioRequested: false }),
    ).toBe(false);
    expect(
      isAudioCaptureError(err, { ...ownPickerCapture, phase: 'publish' }),
    ).toBe(false);
  });

  it('ignores other error names', () => {
    for (const name of ['NotAllowedError', 'NotFoundError', 'TypeError']) {
      expect(
        isAudioCaptureError(domError(name, 'audio'), ownPickerCapture),
      ).toBe(false);
    }
    expect(isAudioCaptureError('audio', ownPickerCapture)).toBe(false);
    expect(isAudioCaptureError(undefined, ownPickerCapture)).toBe(false);
  });
});

describe('shouldRetryWithoutAudio', () => {
  const err = domError('NotReadableError', 'Could not start audio source');

  it('retries an audio failure where a retry is possible', () => {
    expect(
      shouldRetryWithoutAudio(err, { ...ownPickerCapture, canRetry: true }),
    ).toBe(true);
  });

  it('never retries where it cannot (web, Wayland, already retried)', () => {
    expect(
      shouldRetryWithoutAudio(err, { ...ownPickerCapture, canRetry: false }),
    ).toBe(false);
  });

  it('never retries a video-only attempt', () => {
    expect(
      shouldRetryWithoutAudio(err, {
        ...ownPickerCapture,
        audioRequested: false,
        canRetry: true,
      }),
    ).toBe(false);
  });

  it('does not retry permission or source errors', () => {
    for (const name of ['NotAllowedError', 'NotFoundError']) {
      expect(
        shouldRetryWithoutAudio(domError(name, ''), {
          ...ownPickerCapture,
          canRetry: true,
        }),
      ).toBe(false);
    }
  });
});

describe('classifyScreenShareError', () => {
  it('reports a publish failure with its reason', () => {
    const result = classifyScreenShareError(
      new Error('E2EE worker failed to start'),
      { ...ownPickerCapture, phase: 'publish' },
    );
    expect(result.kind).toBe('publish-failed');
    expect(result.message).toContain("couldn't be sent to the call");
    expect(result.message).toContain('E2EE worker failed to start');
  });

  it('treats a browser picker cancel as a cancel, silently', () => {
    const result = classifyScreenShareError(
      domError('NotAllowedError', 'Permission denied'),
      { ...ownPickerCapture, ownPicker: false },
    );
    expect(result).toEqual({ kind: 'cancelled', message: null });
  });

  it('reports a system denial on the web', () => {
    const result = classifyScreenShareError(
      domError('NotAllowedError', 'Permission denied by system'),
      { ...ownPickerCapture, ownPicker: false },
    );
    expect(result.kind).toBe('permission-denied');
    expect(result.message).toBeTruthy();
  });

  it("reports any NotAllowedError from Meza's own picker, with the macOS hint there", () => {
    const err = domError('NotAllowedError', 'Permission denied');
    const mac = classifyScreenShareError(err, {
      ...ownPickerCapture,
      platform: 'darwin',
    });
    expect(mac.kind).toBe('permission-denied');
    expect(mac.message).toContain('Screen Recording');
    const win = classifyScreenShareError(err, {
      ...ownPickerCapture,
      platform: 'win32',
    });
    expect(win.kind).toBe('permission-denied');
    expect(win.message).not.toContain('Screen Recording');
  });

  it('reports a vanished source', () => {
    const result = classifyScreenShareError(
      domError('NotFoundError', 'Requested device not found'),
      ownPickerCapture,
    );
    expect(result.kind).toBe('source-gone');
  });

  it('reports an audio failure that was not retried', () => {
    const result = classifyScreenShareError(
      domError('NotReadableError', 'Could not start audio source'),
      { ...ownPickerCapture, ownPicker: false },
    );
    expect(result.kind).toBe('audio-failed');
    expect(result.message).toContain('system audio');
  });

  it('says what Linux needs for system audio', () => {
    const err = domError('NotReadableError', 'Could not start audio source');
    const ctx = { ...ownPickerCapture, ownPicker: false };
    expect(
      classifyScreenShareError(err, { ...ctx, platform: 'linux' }).message,
    ).toContain('PipeWire with pipewire-pulse');
    expect(
      classifyScreenShareError(err, { ...ctx, platform: 'darwin' }).message,
    ).not.toContain('PulseAudio');
    expect(audioFallbackNotice('linux')).toContain('PulseAudio');
    expect(audioFallbackNotice('win32')).toBe(
      "Sharing without sound: system audio couldn't be captured.",
    );
  });

  it('reports other capture failures with their reason', () => {
    const result = classifyScreenShareError(
      domError('NotReadableError', 'Could not start video source'),
      ownPickerCapture,
    );
    expect(result.kind).toBe('capture-failed');
    expect(result.message).toContain('Could not start video source');
  });

  it('copes with non-Error values', () => {
    expect(classifyScreenShareError(undefined, ownPickerCapture).kind).toBe(
      'capture-failed',
    );
    expect(
      classifyScreenShareError('boom', {
        ...ownPickerCapture,
        audioRequested: false,
      }).message,
    ).toContain('boom');
  });
});
