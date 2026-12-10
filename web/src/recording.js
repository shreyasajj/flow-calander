// A recording the server could not write down yet (Whisper down, no connection, an ended
// sign-in), kept in this device's storage so it survives a sign-in, a reload and a restart. One at
// a time, and never replaced: while one is kept, a newer one is not stored. A recording that is not
// stored (that case, or too large for the storage) is kept only while the dialog is open, and the
// dialog says so.
export const RECORDING_KEY = 'flow_voice_recording';
const MAX_STORED = 2 * 1024 * 1024; // characters of base64: about 1.5 MB of audio, minutes of speech

/** Keep `blob` (recorded at `at`, epoch ms). @returns {Promise<boolean>} whether it was stored */
export async function storeRecording(blob, at = Date.now()) {
  if (localStorage.getItem(RECORDING_KEY) !== null) return false;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const data = btoa(binary);
  if (data.length > MAX_STORED) return false;
  try {
    localStorage.setItem(RECORDING_KEY, JSON.stringify({ type: blob.type, at, data }));
    return true;
  } catch {
    return false;
  }
}

/** The kept recording: { blob, at }, or null. */
export function storedRecording() {
  try {
    const { type, at, data } = JSON.parse(localStorage.getItem(RECORDING_KEY));
    return { blob: new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type }), at };
  } catch {
    return null;
  }
}

export function forgetRecording() {
  localStorage.removeItem(RECORDING_KEY);
}
