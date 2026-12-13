import { describe, expect, it, vi } from 'vitest';
import { copyText } from './clipboard.ts';

describe('copyText', () => {
  it('uses the Clipboard API when it works', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const execCopy = vi.fn();
    expect(await copyText('hi', { clipboard: { writeText }, execCopy })).toBe(
      true,
    );
    expect(writeText).toHaveBeenCalledWith('hi');
    expect(execCopy).not.toHaveBeenCalled();
  });

  it('falls back when there is no Clipboard API (plain http)', async () => {
    const execCopy = vi.fn().mockReturnValue(true);
    expect(await copyText('hi', { execCopy })).toBe(true);
    expect(execCopy).toHaveBeenCalledWith('hi');
  });

  it('falls back when the Clipboard API refuses', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('not focused'));
    const execCopy = vi.fn().mockReturnValue(true);
    expect(await copyText('hi', { clipboard: { writeText }, execCopy })).toBe(
      true,
    );
    expect(execCopy).toHaveBeenCalledWith('hi');
  });

  it('resolves false, never rejects, when nothing works', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    const execCopy = vi.fn().mockReturnValue(false);
    await expect(
      copyText('hi', { clipboard: { writeText }, execCopy }),
    ).resolves.toBe(false);
    await expect(copyText('hi', {})).resolves.toBe(false);
  });
});
