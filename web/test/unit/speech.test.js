// Spoken replies: the Whisper server's voice, the device's voice as a fallback.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { speak, stopSpeaking, getSpeakReplies, setSpeakReplies } from '../../src/speech.js';
import { setServerUrl } from '../../src/api.js';

/** A fake <audio>: play() starts, then the test ends or fails it. */
class FakeAudio {
  static last;
  constructor(src) {
    this.src = src;
    this.paused = true;
    FakeAudio.last = this;
  }
  play() {
    this.paused = false;
    return FakeAudio.playResult ?? Promise.resolve();
  }
  pause() { this.paused = true; }
}

let utterances;
const synth = { speak: vi.fn((u) => { utterances.push(u); u[`on${synth.outcome}`]?.(); }), cancel: vi.fn(), outcome: 'end' };
const server = (handler) => vi.stubGlobal('fetch', vi.fn(handler));
const audioReply = () => new Response(new Blob(['MP3'], { type: 'audio/mpeg' }), { status: 200 });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  utterances = [];
  synth.outcome = 'end';
  FakeAudio.playResult = undefined;
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('speechSynthesis', synth);
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(text) { this.text = text; } });
  URL.createObjectURL = vi.fn(() => 'blob:speech');
  URL.revokeObjectURL = vi.fn();
  server(async () => audioReply());
});
afterEach(() => {
  stopSpeaking();
  vi.unstubAllGlobals();
});

describe('the "speak replies" switch', () => {
  it('is off until turned on, and remembered', () => {
    expect(getSpeakReplies()).toBe(false);
    setSpeakReplies(true);
    expect(getSpeakReplies()).toBe(true);
    setSpeakReplies(false);
    expect(getSpeakReplies()).toBe(false);
  });
});

describe('speak', () => {
  it('plays the server\'s voice and resolves when it has finished', async () => {
    setServerUrl('https://flow.example.com');
    localStorage.setItem('flow_token', 'tok');
    let done = false;
    const spoken = speak('Gym at 7.').then((via) => { done = via; });
    await flush();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://flow.example.com/api/ai/speech');
    expect(JSON.parse(init.body)).toEqual({ text: 'Gym at 7.' });
    expect(init.headers).toMatchObject({ 'x-auth-token': 'tok', 'Content-Type': 'application/json' });
    expect(FakeAudio.last.src).toBe('blob:speech');
    expect(done).toBe(false);
    FakeAudio.last.onended();
    await spoken;
    expect(done).toBe('server');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:speech');
    setServerUrl('');
  });

  it('nothing to say is a no-op', async () => {
    expect(await speak('   ')).toBe('none');
    expect(await speak(undefined)).toBe('none');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a new reply interrupts the one being read', async () => {
    speak('first');
    await flush();
    const first = FakeAudio.last;
    const second = speak('second');
    expect(first.paused).toBe(true);
    await flush();
    FakeAudio.last.onended();
    expect(await second).toBe('server');
  });

  it('stopSpeaking silences the server voice and the device voice', async () => {
    speak('long plan');
    await flush();
    const audio = FakeAudio.last;
    stopSpeaking();
    expect(audio.paused).toBe(true);
    expect(synth.cancel).toHaveBeenCalled();
    audio.onended(); // the interrupted reading finishing late doesn't touch the next one
  });

  it('falls back to the device\'s voice when the server can\'t speak', async () => {
    server(async () => new Response(JSON.stringify({ error: 'No Whisper server configured' }), { status: 502 }));
    expect(await speak('Gym at 7.')).toBe('device');
    expect(utterances[0].text).toBe('Gym at 7.');
  });

  it('…or when the audio won\'t play', async () => {
    FakeAudio.playResult = Promise.reject(new Error('NotAllowedError'));
    expect(await speak('a')).toBe('device');
    FakeAudio.playResult = undefined;
    const spoken = speak('b');
    await flush();
    FakeAudio.last.onerror();
    expect(await spoken).toBe('device');
  });

  it('says "none" when the device voice fails or doesn\'t exist', async () => {
    server(async () => new Response('oops', { status: 500 }));
    synth.outcome = 'error';
    expect(await speak('a')).toBe('none');
    vi.stubGlobal('speechSynthesis', undefined);
    expect(await speak('a')).toBe('none');
    vi.stubGlobal('speechSynthesis', synth);
    vi.stubGlobal('SpeechSynthesisUtterance', undefined);
    expect(await speak('a')).toBe('none');
  });

  it('without fallback, a server failure is an error with the reason', async () => {
    server(async () => new Response(JSON.stringify({ error: 'Text-to-speech responded 404: model not installed' }), { status: 502 }));
    await expect(speak('a', { fallback: false })).rejects.toThrow('Text-to-speech responded 404: model not installed');
    server(async () => new Response('not json', { status: 500 }));
    await expect(speak('a', { fallback: false })).rejects.toThrow('Text-to-speech failed (500)');
    FakeAudio.playResult = undefined;
    server(async () => audioReply());
    const spoken = speak('a', { fallback: false });
    await flush();
    FakeAudio.last.onerror();
    await expect(spoken).rejects.toThrow('This device could not play the audio');
    expect(utterances).toEqual([]);
  });
});
