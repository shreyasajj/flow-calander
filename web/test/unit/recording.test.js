import { describe, it, expect, vi } from 'vitest';
import { storeRecording, storedRecording, forgetRecording, RECORDING_KEY } from '../../src/recording.js';

const audio = (bytes = [1, 2, 3, 250, 255]) => new Blob([new Uint8Array(bytes)], { type: 'audio/webm;codecs=opus' });

describe('a recording kept on this device until it is written down', () => {
  it('is stored and read back byte for byte, with its type and time', async () => {
    expect(await storeRecording(audio(), 1234)).toBe(true);
    const kept = storedRecording();
    expect(kept.at).toBe(1234);
    expect(kept.blob.type).toBe('audio/webm;codecs=opus');
    expect(new Uint8Array(await kept.blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 250, 255]));
  });

  it('a long recording is stored in one piece', async () => {
    const bytes = Array.from({ length: 100000 }, (_, i) => i % 256);
    expect(await storeRecording(audio(bytes), 1)).toBe(true);
    expect(new Uint8Array(await storedRecording().blob.arrayBuffer())).toEqual(new Uint8Array(bytes));
  });

  it('one kept already is never replaced by a newer one', async () => {
    await storeRecording(audio([1]), 1);
    expect(await storeRecording(audio([2]), 2)).toBe(false);
    expect(storedRecording().at).toBe(1);
  });

  it('is forgotten when asked', async () => {
    await storeRecording(audio(), 1);
    forgetRecording();
    expect(storedRecording()).toBeNull();
  });

  it('nothing stored, or something unreadable, reads as no recording', () => {
    expect(storedRecording()).toBeNull();
    localStorage.setItem(RECORDING_KEY, '{');
    expect(storedRecording()).toBeNull();
    localStorage.setItem(RECORDING_KEY, JSON.stringify({ at: 1 }));
    expect(storedRecording()).toBeNull();
  });

  it('is not stored when the device has no room, and says so', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(await storeRecording(audio(), 1)).toBe(false);
  });

  it('is not stored when it is too large for the device, and says so', async () => {
    expect(await storeRecording(new Blob([new Uint8Array(3 * 1024 * 1024)]), 1)).toBe(false);
    expect(storedRecording()).toBeNull();
  });
});
