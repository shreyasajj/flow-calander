import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import VoiceModal from '../../src/components/Voice.jsx';
import { setPlatform } from '../../src/platform.js';
import { setServerUrl } from '../../src/api.js';
import { installFakeServer, fail } from '../fakeServer.js';

afterEach(() => vi.unstubAllGlobals());

/** A MediaRecorder that "records" 4 KB of audio and hands it over on stop(). */
class FakeRecorder {
  static isTypeSupported() { return true; }
  constructor(stream, opts) { this.mimeType = opts?.mimeType || 'audio/webm'; this.state = 'inactive'; }
  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob([new Uint8Array(4000)], { type: this.mimeType }) });
    this.onstop?.();
  }
}

/** Voice.jsx detects recording/speech support at import time, so load a fresh copy. */
async function loadVoice({ recorder = FakeRecorder, getUserMedia, speechRecognition } = {}) {
  if (recorder) vi.stubGlobal('MediaRecorder', recorder);
  if (speechRecognition) vi.stubGlobal('SpeechRecognition', speechRecognition);
  const stream = { getTracks: () => [{ stop: vi.fn() }] };
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: getUserMedia || vi.fn().mockResolvedValue(stream) },
    configurable: true,
  });
  vi.resetModules();
  return (await import('../../src/components/Voice.jsx')).default;
}

const tapToSpeak = () => userEvent.click(screen.getByRole('button', { name: /tap to speak/i }));
const stop = () => userEvent.click(screen.getByRole('button', { name: /stop/i }));
const textBox = () => screen.getByPlaceholderText(/type it here/);

describe('<VoiceModal>', () => {
  it('starts with shared text and turns it into a draft via the AI endpoint', async () => {
    setServerUrl('https://flow.example.com');
    const draft = { title: 'Book dentist', priority: 'medium' };
    const server = installFakeServer({ routes: { 'POST /ai/task': { draft } } });
    const onDraft = vi.fn();
    render(<VoiceModal initialText="book the dentist next week" onClose={vi.fn()} onDraft={onDraft} />);
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('book the dentist next week');
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(server.calls[0]).toMatchObject({ url: 'https://flow.example.com/api/ai/task', body: { text: 'book the dentist next week' } });
    expect(onDraft).toHaveBeenCalledWith(draft);
  });

  it('uses native device speech recognition when the host provides it', async () => {
    installFakeServer();
    const speech = {
      available: vi.fn().mockResolvedValue(true),
      listen: vi.fn(async ({ onPartial }) => { onPartial('mow the'); return 'mow the lawn on saturday'; }),
      stop: vi.fn().mockResolvedValue(),
    };
    setPlatform({ speech });
    render(<VoiceModal onClose={vi.fn()} onDraft={vi.fn()} />);
    expect(await screen.findByText(/device's speech recognition/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /tap to speak/i }));
    await waitFor(() => expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('mow the lawn on saturday'));
    expect(speech.listen).toHaveBeenCalledOnce();
  });

  it('prefers the self-hosted Whisper server when configured', async () => {
    installFakeServer();
    vi.stubGlobal('MediaRecorder', class { static isTypeSupported() { return true; } });
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn() }, configurable: true });
    // canRecord is evaluated at import time, so load a fresh module copy.
    vi.resetModules();
    const { default: FreshVoice } = await import('../../src/components/Voice.jsx');
    setPlatform({ speech: { available: vi.fn().mockResolvedValue(true), listen: vi.fn(), stop: vi.fn() } });
    render(<FreshVoice whisperEnabled onClose={vi.fn()} onDraft={vi.fn()} />);
    expect(screen.getByText(/your own Whisper server/)).toBeInTheDocument();
  });

  it('shows AI errors without closing', async () => {
    installFakeServer({ routes: { 'POST /ai/task': () => new Response(JSON.stringify({ error: 'Could not reach the AI model' }), { status: 502 }) } });
    const onDraft = vi.fn();
    render(<VoiceModal initialText="something" onClose={vi.fn()} onDraft={onDraft} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(await screen.findByText('Could not reach the AI model')).toBeInTheDocument();
    expect(onDraft).not.toHaveBeenCalled();
  });

  it('records with Whisper and appends the transcript to what was typed', async () => {
    const server = installFakeServer({ routes: { 'POST /ai/transcribe': { text: 'and book the dentist' } } });
    localStorage.setItem('flow_token', 'tok');
    const Voice = await loadVoice();
    render(<Voice whisperEnabled initialText="call mom" onClose={vi.fn()} onDraft={vi.fn()} />);
    await tapToSpeak();
    await stop();
    await waitFor(() => expect(textBox()).toHaveValue('call mom and book the dentist'));
    const upload = server.calls.find((c) => c.path === '/ai/transcribe');
    expect(upload.headers).toMatchObject({ 'x-auth-token': 'tok', 'Content-Type': 'audio/webm;codecs=opus' });
  });
});

describe('<VoiceModal> unhappy paths', () => {
  it('nothing can be created from empty text', () => {
    installFakeServer();
    render(<VoiceModal onClose={vi.fn()} onDraft={vi.fn()} />);
    expect(screen.getByRole('button', { name: /create with ai/i })).toBeDisabled();
  });

  it('without any speech engine it says to type instead', () => {
    installFakeServer();
    render(<VoiceModal onClose={vi.fn()} onDraft={vi.fn()} />);
    expect(screen.getByText(/Voice input isn't supported by this browser/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /tap to speak/i })).toBeNull();
  });

  it('a device speech failure is shown and the mic can be tried again', async () => {
    installFakeServer();
    setPlatform({ speech: { available: vi.fn().mockResolvedValue(true), listen: vi.fn().mockRejectedValue(new Error('No speech recognition service on this phone')), stop: vi.fn().mockResolvedValue() } });
    render(<VoiceModal onClose={vi.fn()} onDraft={vi.fn()} />);
    await screen.findByText(/device's speech recognition/);
    await tapToSpeak();
    expect(await screen.findByText('No speech recognition service on this phone')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /tap to speak/i })).toBeEnabled();
  });

  it('a device that reports no speech service falls back to typing', async () => {
    installFakeServer();
    setPlatform({ speech: { available: vi.fn().mockResolvedValue(false), listen: vi.fn(), stop: vi.fn() } });
    render(<VoiceModal onClose={vi.fn()} onDraft={vi.fn()} />);
    expect(await screen.findByText(/Voice input isn't supported/)).toBeInTheDocument();
  });

  it('a denied microphone is explained', async () => {
    installFakeServer();
    const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    const Voice = await loadVoice({ getUserMedia: vi.fn().mockRejectedValue(denied) });
    render(<Voice whisperEnabled onClose={vi.fn()} onDraft={vi.fn()} />);
    await tapToSpeak();
    expect(await screen.findByText('Microphone access was denied. Allow it in your browser settings.')).toBeInTheDocument();
  });

  it('a Whisper failure is shown and the typed text is kept', async () => {
    installFakeServer({ routes: { 'POST /ai/transcribe': fail(502, 'Whisper server responded 500: CUDA out of memory') } });
    const Voice = await loadVoice();
    render(<Voice whisperEnabled initialText="call mom" onClose={vi.fn()} onDraft={vi.fn()} />);
    await tapToSpeak();
    await stop();
    expect(await screen.findByText('Whisper server responded 500: CUDA out of memory')).toBeInTheDocument();
    expect(textBox()).toHaveValue('call mom');
    expect(screen.getByRole('button', { name: /tap to speak/i })).toBeEnabled();
  });

  it('a recording that is too short is ignored without calling the server', async () => {
    const server = installFakeServer();
    class Silent extends FakeRecorder {
      stop() { this.ondataavailable?.({ data: new Blob([new Uint8Array(10)]) }); this.onstop?.(); }
    }
    const Voice = await loadVoice({ recorder: Silent });
    render(<Voice whisperEnabled onClose={vi.fn()} onDraft={vi.fn()} />);
    await tapToSpeak();
    await stop();
    expect(screen.getByRole('button', { name: /tap to speak/i })).toBeInTheDocument();
    expect(server.calls.some((c) => c.path === '/ai/transcribe')).toBe(false);
  });

  it('browser speech recognition errors are shown', async () => {
    installFakeServer();
    class DeniedSR {
      start() { queueMicrotask(() => { this.onerror?.({ error: 'not-allowed' }); this.onend?.(); }); }
      stop() {}
      abort() {}
    }
    const Voice = await loadVoice({ recorder: null, speechRecognition: DeniedSR });
    render(<Voice onClose={vi.fn()} onDraft={vi.fn()} />);
    expect(screen.getByText(/this browser's speech recognition/)).toBeInTheDocument();
    await tapToSpeak();
    expect(await screen.findByText(/Microphone access was denied/)).toBeInTheDocument();
  });
});
