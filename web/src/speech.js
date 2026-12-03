// Spoken replies: read the assistant's answers aloud, so you can plan without
// looking at the screen (in the car, say). The voice comes from your Whisper
// server's text-to-speech; without one, the device's own voice is used.
import { apiUrl, authHeaders } from './api.js';

const KEY = 'flow_speak_replies';

export const getSpeakReplies = () => localStorage.getItem(KEY) === '1';
export const setSpeakReplies = (on) => localStorage.setItem(KEY, on ? '1' : '0');

let current = null; // { audio, url } while the server's voice is playing

/** Stop whatever is being read out. */
export function stopSpeaking() {
  if (current) {
    current.audio.pause();
    URL.revokeObjectURL(current.url);
    current = null;
  }
  window.speechSynthesis?.cancel();
}

async function speakWithServer(text) {
  const res = await fetch(apiUrl('/ai/speech'), {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ text }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Text-to-speech failed (${res.status})`);
  }
  const url = URL.createObjectURL(await res.blob());
  const audio = new Audio(url);
  const playing = { audio, url };
  current = playing;
  await new Promise((resolve, reject) => {
    audio.onended = resolve;
    audio.onerror = () => reject(new Error('This device could not play the audio'));
    audio.play().catch(reject);
  }).finally(() => {
    if (current === playing) stopSpeaking();
  });
}

function speakWithDevice(text) {
  const synth = window.speechSynthesis;
  if (!synth || typeof window.SpeechSynthesisUtterance === 'undefined') return Promise.resolve(false);
  return new Promise((resolve) => {
    const utterance = new window.SpeechSynthesisUtterance(text);
    utterance.onend = () => resolve(true);
    utterance.onerror = () => resolve(false);
    synth.speak(utterance);
  });
}

/**
 * Read `text` aloud; resolves when it has finished. Returns 'server', 'device'
 * or 'none' (nothing could speak). With `fallback: false` a server failure
 * throws instead of falling back to the device's voice (for "Test voice").
 */
export async function speak(text, { fallback = true } = {}) {
  stopSpeaking();
  if (!text?.trim()) return 'none';
  try {
    await speakWithServer(text);
    return 'server';
  } catch (e) {
    if (!fallback) throw e;
    return (await speakWithDevice(text)) ? 'device' : 'none';
  }
}
