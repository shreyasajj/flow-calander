import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import VoiceModal from '../../src/components/Voice.jsx';
import { setPlatform } from '../../src/platform.js';
import { setServerUrl } from '../../src/api.js';
import { installFakeServer, fail, offline } from '../fakeServer.js';
import { queuedCaptures } from '../../src/capture.js';

const speech = vi.hoisted(() => ({ speak: vi.fn(), stopSpeaking: vi.fn(), getSpeakReplies: vi.fn(), setSpeakReplies: vi.fn() }));
vi.mock('../../src/speech.js', () => speech);

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.clearAllMocks();
  speech.getSpeakReplies.mockReturnValue(false);
});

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
    const result = { type: 'task', draft: { title: 'Book dentist', priority: 'medium' } };
    const server = installFakeServer({ routes: { 'POST /ai/assist': result } });
    const onResult = vi.fn();
    render(<VoiceModal initialText="book the dentist next week" onClose={vi.fn()} onResult={onResult} />);
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('book the dentist next week');
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(server.calls[0]).toMatchObject({ url: 'https://flow.example.com/api/ai/assist', body: { messages: [{ role: 'user', content: 'book the dentist next week' }] } });
    expect(onResult).toHaveBeenCalledWith(result);
  });

  it('uses native device speech recognition when the host provides it', async () => {
    installFakeServer();
    const speech = {
      available: vi.fn().mockResolvedValue(true),
      listen: vi.fn(async ({ onPartial }) => { onPartial('mow the'); return 'mow the lawn on saturday'; }),
      stop: vi.fn().mockResolvedValue(),
    };
    setPlatform({ speech });
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} />);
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
    render(<FreshVoice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
    expect(screen.getByText(/your own Whisper server/)).toBeInTheDocument();
  });

  it('answers follow-up questions in a conversation until the AI has what it needs', async () => {
    const replies = [
      { type: 'question', question: 'What time is the meeting?' },
      { type: 'event', draft: { title: 'Meeting with Sam' } },
    ];
    const server = installFakeServer({ routes: { 'POST /ai/assist': () => replies.shift() } });
    const onResult = vi.fn();
    render(<VoiceModal initialText="meeting with Sam on Friday" onClose={vi.fn()} onResult={onResult} />);
    expect(screen.getByText(/gym every weekday at 7am/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(await screen.findByText('What time is the meeting?')).toHaveClass('chat-msg', 'assistant');
    expect(screen.getByText('meeting with Sam on Friday')).toHaveClass('chat-msg', 'user');
    expect(screen.getByPlaceholderText('Your answer…')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Reply' })).toBeDisabled();
    await userEvent.type(screen.getByPlaceholderText('Your answer…'), '3pm');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith({ type: 'event', draft: { title: 'Meeting with Sam' } }));
    expect(server.calls[1].body.messages).toEqual([
      { role: 'user', content: 'meeting with Sam on Friday' },
      { role: 'assistant', content: 'What time is the meeting?' },
      { role: 'user', content: '3pm' },
    ]);
  });

  it('answers questions about the plan in the conversation; the plan button asks for today', async () => {
    const replies = [
      { type: 'answer', answer: 'Standup at 9, then the report.', spoken: 'Standup at 9, then the report.' },
      { type: 'answer', answer: 'You are free after 3.', spoken: 'You are free after 3.' },
    ];
    const server = installFakeServer({ routes: { 'POST /ai/assist': () => replies.shift() } });
    const onResult = vi.fn();
    render(<VoiceModal onClose={vi.fn()} onResult={onResult} />);
    await userEvent.click(screen.getByRole('button', { name: /What's my plan today\?/ }));
    expect(await screen.findByText('Standup at 9, then the report.')).toHaveClass('chat-msg', 'assistant');
    expect(screen.queryByRole('button', { name: /What's my plan today\?/ })).toBeNull();
    expect(speech.speak).not.toHaveBeenCalled(); // speaking is off
    await userEvent.type(screen.getByPlaceholderText('Your answer…'), 'and when am I free?');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    expect(await screen.findByText('You are free after 3.')).toBeInTheDocument();
    expect(server.calls[1].body.messages).toEqual([
      { role: 'user', content: 'What\'s my plan today?' },
      { role: 'assistant', content: 'Standup at 9, then the report.', kind: 'answer' },
      { role: 'user', content: 'and when am I free?' },
    ]);
    expect(onResult).not.toHaveBeenCalled();
  });

  it('review B2: an answer the server marks as the model\'s is shown as its reading, not checked; the conversation keeps its words alone', async () => {
    const replies = [
      { type: 'answer', answer: 'Standup at 9.', from: 'model', spoken: 'The model\'s reading, not checked: Standup at 9.' },
      { type: 'answer', answer: 'You are free after 3.', spoken: 'You are free after 3.' },
    ];
    const server = installFakeServer({ routes: { 'POST /ai/assist': () => replies.shift() } });
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /What's my plan today\?/ }));
    const line = (await screen.findByText('Standup at 9.')).closest('.chat-msg');
    expect(line).toHaveTextContent('The model\'s reading, not checked');
    await userEvent.type(screen.getByPlaceholderText('Your answer…'), 'and when am I free?');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    const older = (await screen.findByText('You are free after 3.')).closest('.chat-msg');
    expect(older).not.toHaveTextContent('reading');
    expect(server.calls[1].body.messages[1]).toEqual({ role: 'assistant', content: 'Standup at 9.', kind: 'answer' });
  });

  it('with "Speak replies" on, every reply is read out, even when the dialog hands over to the review form', async () => {
    const replies = [
      { type: 'question', question: 'What time?', spoken: 'What time?' },
      { type: 'event', draft: { title: 'Lunch' }, spoken: 'I\'ll add lunch at noon.' },
    ];
    installFakeServer({ routes: { 'POST /ai/assist': () => replies.shift() } });
    const onResult = vi.fn();
    const onClose = vi.fn();
    render(<VoiceModal initialText="lunch with Sam" onClose={onClose} onResult={onResult} />);
    const toggle = screen.getByRole('button', { name: /Speak replies/ });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(toggle);
    expect(speech.setSpeakReplies).toHaveBeenCalledWith(true);
    expect(screen.getByRole('button', { name: /Speaking replies/ })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await screen.findByText('What time?');
    expect(speech.speak).toHaveBeenLastCalledWith('What time?');
    await userEvent.type(screen.getByPlaceholderText('Your answer…'), 'noon');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    await waitFor(() => expect(onResult).toHaveBeenCalled());
    expect(speech.speak).toHaveBeenLastCalledWith('I\'ll add lunch at noon.');
    expect(speech.stopSpeaking).toHaveBeenCalled(); // a new request interrupts the last reply
    expect(onClose).not.toHaveBeenCalled();
  });

  it('turning speaking off, closing or cancelling stops the voice', async () => {
    speech.getSpeakReplies.mockReturnValue(true);
    installFakeServer();
    const onClose = vi.fn();
    render(<VoiceModal onClose={onClose} onResult={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Speaking replies/ }));
    expect(speech.setSpeakReplies).toHaveBeenCalledWith(false);
    expect(speech.stopSpeaking).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    fireEvent.mouseDown(document.querySelector('.modal-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(speech.stopSpeaking).toHaveBeenCalledTimes(4);
  });

  it('tapping the mic stops the voice so it doesn\'t talk over you', async () => {
    installFakeServer();
    const speechApi = { available: vi.fn().mockResolvedValue(true), listen: vi.fn(() => new Promise(() => {})), stop: vi.fn().mockResolvedValue() };
    setPlatform({ speech: speechApi });
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} />);
    await screen.findByText(/device's speech recognition/);
    await userEvent.click(screen.getByRole('button', { name: /tap to speak/i }));
    expect(speech.stopSpeaking).toHaveBeenCalled();
    expect(speechApi.listen).toHaveBeenCalled();
  });

  it('shows AI errors without closing', async () => {
    installFakeServer({ routes: { 'POST /ai/assist': () => new Response(JSON.stringify({ error: 'Could not reach the AI model' }), { status: 502 }) } });
    const onResult = vi.fn();
    render(<VoiceModal initialText="something" onClose={vi.fn()} onResult={onResult} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(await screen.findByText('Could not reach the AI model')).toBeInTheDocument();
    expect(onResult).not.toHaveBeenCalled();
  });

  it('records with Whisper and appends the transcript to what was typed', async () => {
    const server = installFakeServer({ routes: { 'POST /ai/transcribe': { text: 'and book the dentist' } } });
    localStorage.setItem('flow_token', 'tok');
    const Voice = await loadVoice();
    render(<Voice whisperEnabled initialText="call mom" onClose={vi.fn()} onResult={vi.fn()} />);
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
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} />);
    expect(screen.getByRole('button', { name: /create with ai/i })).toBeDisabled();
  });

  it('without any speech engine it says to type instead', () => {
    installFakeServer();
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} />);
    expect(screen.getByText(/Voice input isn't supported by this browser/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /tap to speak/i })).toBeNull();
  });

  it('a device speech failure is shown and the mic can be tried again', async () => {
    installFakeServer();
    setPlatform({ speech: { available: vi.fn().mockResolvedValue(true), listen: vi.fn().mockRejectedValue(new Error('No speech recognition service on this phone')), stop: vi.fn().mockResolvedValue() } });
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} />);
    await screen.findByText(/device's speech recognition/);
    await tapToSpeak();
    expect(await screen.findByText('No speech recognition service on this phone')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /tap to speak/i })).toBeEnabled();
  });

  it('a device that reports no speech service falls back to typing', async () => {
    installFakeServer();
    setPlatform({ speech: { available: vi.fn().mockResolvedValue(false), listen: vi.fn(), stop: vi.fn() } });
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} />);
    expect(await screen.findByText(/Voice input isn't supported/)).toBeInTheDocument();
  });

  it('a denied microphone is explained', async () => {
    installFakeServer();
    const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    const Voice = await loadVoice({ getUserMedia: vi.fn().mockRejectedValue(denied) });
    render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
    await tapToSpeak();
    expect(await screen.findByText('Microphone access was denied. Allow it in your browser settings.')).toBeInTheDocument();
  });

  it('a Whisper failure is shown and the typed text is kept', async () => {
    installFakeServer({ routes: { 'POST /ai/transcribe': fail(502, 'Whisper server responded 500: CUDA out of memory') } });
    const Voice = await loadVoice();
    render(<Voice whisperEnabled initialText="call mom" onClose={vi.fn()} onResult={vi.fn()} />);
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
    render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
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
    render(<Voice onClose={vi.fn()} onResult={vi.fn()} />);
    expect(screen.getByText(/this browser's speech recognition/)).toBeInTheDocument();
    await tapToSpeak();
    expect(await screen.findByText(/Microphone access was denied/)).toBeInTheDocument();
  });
});

/** Browser SpeechRecognition stand-in; the test drives its events. */
class FakeSR {
  constructor() { FakeSR.last = this; this.stop = vi.fn(); }
  start() {}
  abort() {}
}
const result = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal });

describe('<VoiceModal> recording details', () => {
  it('without a preferred audio format the browser default is used and labelled webm', async () => {
    const server = installFakeServer({ routes: { 'POST /ai/transcribe': { text: 'water the plants' } } });
    let options = 'unset';
    class NoFormats extends FakeRecorder {
      static isTypeSupported() { return false; }
      constructor(stream, opts) { super(stream, opts); options = opts; this.mimeType = ''; }
    }
    const Voice = await loadVoice({ recorder: NoFormats });
    render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
    await tapToSpeak();
    await stop();
    await waitFor(() => expect(textBox()).toHaveValue('water the plants'));
    expect(options).toBeUndefined();
    expect(server.calls.find((c) => c.path === '/ai/transcribe').headers['Content-Type']).toBe('audio/webm');
  });

  it('a transcription error page that is not JSON reports the status', async () => {
    installFakeServer({ routes: { 'POST /ai/transcribe': () => new Response('<html>Bad gateway</html>', { status: 502 }) } });
    const Voice = await loadVoice();
    render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
    await tapToSpeak();
    await stop();
    expect(await screen.findByText('Transcription failed (502)')).toBeInTheDocument();
  });

  it('a missing microphone is explained', async () => {
    installFakeServer();
    const missing = Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' });
    const Voice = await loadVoice({ getUserMedia: vi.fn().mockRejectedValue(missing) });
    render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
    await tapToSpeak();
    expect(await screen.findByText('Could not start recording: Requested device not found')).toBeInTheDocument();
  });
});

describe('<VoiceModal> browser speech recognition', () => {
  it('adds final and in-progress words to what was typed, and Stop ends listening', async () => {
    installFakeServer();
    const Voice = await loadVoice({ recorder: null, speechRecognition: FakeSR });
    render(<Voice onClose={vi.fn()} onResult={vi.fn()} />);
    await userEvent.type(textBox(), 'call mom');
    await tapToSpeak();
    expect(FakeSR.last.lang).toBe(navigator.language);
    act(() => FakeSR.last.onresult({ resultIndex: 0, results: [result('and dad', true), result('tonight', false)] }));
    expect(textBox()).toHaveValue('call mom and dad tonight');
    await stop();
    expect(FakeSR.last.stop).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: /tap to speak/i })).toBeInTheDocument();
  });

  it('starting with nothing typed shows only what was heard', async () => {
    installFakeServer();
    const Voice = await loadVoice({ recorder: null, speechRecognition: FakeSR });
    render(<Voice onClose={vi.fn()} onResult={vi.fn()} />);
    await tapToSpeak();
    act(() => FakeSR.last.onresult({ resultIndex: 0, results: [result('feed the cat', true)] }));
    act(() => FakeSR.last.onend());
    expect(textBox()).toHaveValue('feed the cat');
    expect(screen.getByRole('button', { name: /tap to speak/i })).toBeInTheDocument();
  });

  it('without a browser language it listens in US English', async () => {
    installFakeServer();
    Object.defineProperty(navigator, 'language', { value: '', configurable: true });
    try {
      const Voice = await loadVoice({ recorder: null, speechRecognition: FakeSR });
      render(<Voice onClose={vi.fn()} onResult={vi.fn()} />);
      await tapToSpeak();
      expect(FakeSR.last.lang).toBe('en-US');
    } finally {
      delete navigator.language;
    }
  });

  it('a cancelled recognition is silent; other errors are shown', async () => {
    installFakeServer();
    const Voice = await loadVoice({ recorder: null, speechRecognition: FakeSR });
    render(<Voice onClose={vi.fn()} onResult={vi.fn()} />);
    await tapToSpeak();
    act(() => FakeSR.last.onerror({ error: 'aborted' }));
    expect(document.querySelector('.error')).toBeNull();
    await tapToSpeak();
    act(() => FakeSR.last.onerror({ error: 'network' }));
    expect(screen.getByText('Speech recognition error: network')).toBeInTheDocument();
  });
});

describe('<VoiceModal> device speech recognition', () => {
  it('Stop asks the device to stop, and hearing nothing keeps the words so far', async () => {
    installFakeServer();
    let finish;
    const speech = {
      available: vi.fn().mockResolvedValue(true),
      listen: vi.fn(({ onPartial }) => { onPartial('milk'); return new Promise((resolve) => { finish = resolve; }); }),
      stop: vi.fn(),
    };
    setPlatform({ speech });
    render(<VoiceModal initialText="buy" onClose={vi.fn()} onResult={vi.fn()} />);
    await screen.findByText(/device's speech recognition/);
    await tapToSpeak();
    expect(textBox()).toHaveValue('buy milk');
    await stop();
    expect(speech.stop).toHaveBeenCalledOnce();
    await act(async () => finish(''));
    expect(textBox()).toHaveValue('buy milk');
    expect(screen.getByRole('button', { name: /tap to speak/i })).toBeInTheDocument();
  });

  it('a device error without a message shows a generic one', async () => {
    installFakeServer();
    setPlatform({ speech: { available: vi.fn().mockResolvedValue(true), listen: vi.fn().mockRejectedValue({}), stop: vi.fn() } });
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} />);
    await screen.findByText(/device's speech recognition/);
    await tapToSpeak();
    expect(await screen.findByText('Speech recognition failed')).toBeInTheDocument();
  });

  it('a device whose speech check fails falls back to typing', async () => {
    installFakeServer();
    setPlatform({ speech: { available: vi.fn().mockRejectedValue(new Error('plugin missing')), listen: vi.fn(), stop: vi.fn() } });
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} />);
    await act(async () => {});
    expect(screen.getByText(/Voice input isn't supported/)).toBeInTheDocument();
  });

  it('closing the dialog stops device listening, even if the device complains', async () => {
    installFakeServer();
    const stopListening = vi.fn(() => { throw new Error('not listening'); });
    setPlatform({ speech: { available: vi.fn().mockResolvedValue(true), listen: vi.fn(), stop: stopListening } });
    const { unmount } = render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} />);
    await screen.findByText(/device's speech recognition/);
    unmount();
    await waitFor(() => expect(stopListening).toHaveBeenCalledOnce());
  });
});

describe('<VoiceModal> closing', () => {
  it('✕ or a click outside closes it; a click inside does not', async () => {
    installFakeServer();
    const onClose = vi.fn();
    render(<VoiceModal onClose={onClose} onResult={vi.fn()} />);
    fireEvent.mouseDown(document.querySelector('.voice-modal'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.querySelector('.modal-backdrop'));
    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe('<VoiceModal> saving for later', () => {
  const envelope = (spoken) => ({
    ok: true, spoken, capture: { id: 'c1', status: 'pending', duplicate: false }, conversation_id: null, results: [],
    schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null,
  });
  const aiDown = () => new Response(JSON.stringify({ error: 'Could not reach the AI model' }), { status: 502 });
  const sent = (server, path) => server.calls.filter((c) => c.method === 'POST' && c.path === path);
  const saveForLater = () => userEvent.click(screen.getByRole('button', { name: 'Save for later' }));

  it('"Save for later" stores the text without asking the AI', async () => {
    const server = installFakeServer({ routes: { 'POST /capture': envelope('Saved. I added 1 task.') } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="  order an ethernet cable " onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith('Saved. I added 1 task.'));
    expect(sent(server, '/capture')[0].body).toMatchObject({ text: 'order an ethernet cable', source: 'app' });
    expect(sent(server, '/ai/assist')).toHaveLength(0);
    expect(speech.speak).not.toHaveBeenCalled();
  });

  it('the saved confirmation is spoken when replies are spoken', async () => {
    speech.getSpeakReplies.mockReturnValue(true);
    installFakeServer({ routes: { 'POST /capture': envelope('Saved. I kept 1 idea in your inbox.') } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="maybe a weather station" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalled());
    expect(speech.speak).toHaveBeenCalledWith('Saved. I kept 1 idea in your inbox.');
  });

  it('"Save for later" needs some text', async () => {
    installFakeServer();
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} onCaptured={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Save for later' })).toBeDisabled();
    await userEvent.type(textBox(), '   ');
    expect(screen.getByRole('button', { name: 'Save for later' })).toBeDisabled();
  });

  it('a failed save is shown and the dialog stays open', async () => {
    installFakeServer({ routes: { 'POST /capture': fail(400, 'Text is required') } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="x" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await saveForLater();
    expect(await screen.findByText('Text is required')).toBeInTheDocument();
    expect(onCaptured).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save for later' })).toBeEnabled();
  });

  it('when the AI is down the request is saved to the inbox instead of being lost', async () => {
    speech.getSpeakReplies.mockReturnValue(true);
    const spoken = "Saved. The AI is unavailable right now, so I'll sort it out when it's back.";
    const server = installFakeServer({ routes: { 'POST /ai/assist': aiDown, 'POST /capture': envelope(spoken) } });
    const onCaptured = vi.fn();
    const onResult = vi.fn();
    render(<VoiceModal initialText="book the dentist" onClose={vi.fn()} onResult={onResult} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    // Said once: the server's sentence already explains it.
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith(spoken));
    expect(sent(server, '/capture')[0].body).toMatchObject({ text: 'book the dentist', source: 'assist_fallback' });
    expect(speech.speak).toHaveBeenCalledWith(spoken);
    expect(onResult).not.toHaveBeenCalled();
    expect(screen.queryByText('Could not reach the AI model')).toBeNull();
  });

  it('a follow-up answer is saved together with what was said before it', async () => {
    const replies = [{ type: 'question', question: 'What time?' }];
    const server = installFakeServer({ routes: { 'POST /ai/assist': () => replies.shift() ?? aiDown(), 'POST /capture': envelope('Saved.') } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="meeting with Sam on Friday" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await userEvent.type(await screen.findByPlaceholderText('Your answer…'), '3pm');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalled());
    expect(sent(server, '/capture')[0].body.text).toBe('meeting with Sam on Friday\n3pm');
  });

  it('asking for today\'s plan while the AI is down keeps nothing and shows the error', async () => {
    const server = installFakeServer({ routes: { 'POST /ai/assist': aiDown, 'POST /capture': envelope('Saved.') } });
    const onCaptured = vi.fn();
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: /What's my plan today\?/ }));
    expect(await screen.findByText('Could not reach the AI model')).toBeInTheDocument();
    expect(sent(server, '/capture')).toHaveLength(0);
    expect(onCaptured).not.toHaveBeenCalled();
  });

  it('if saving also fails, the AI error is shown as before', async () => {
    installFakeServer({ routes: { 'POST /ai/assist': aiDown } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="book the dentist" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(await screen.findByText('Could not reach the AI model')).toBeInTheDocument();
    expect(onCaptured).not.toHaveBeenCalled();
  });

  it('other AI errors are not saved for later', async () => {
    const server = installFakeServer({ routes: { 'POST /ai/assist': fail(400, 'Say what you want to add'), 'POST /capture': envelope('Saved.') } });
    render(<VoiceModal initialText="hmm" onClose={vi.fn()} onResult={vi.fn()} onCaptured={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(await screen.findByText('Say what you want to add')).toBeInTheDocument();
    expect(sent(server, '/capture')).toHaveLength(0);
  });

  it('without a capture handler the dialog is unchanged', async () => {
    const server = installFakeServer({ routes: { 'POST /ai/assist': aiDown, 'POST /capture': envelope('Saved.') } });
    render(<VoiceModal initialText="book the dentist" onClose={vi.fn()} onResult={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Save for later' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(await screen.findByText('Could not reach the AI model')).toBeInTheDocument();
    expect(sent(server, '/capture')).toHaveLength(0);
  });

  it('when the AI is down but the inbox sorted it anyway, the reason is still given', async () => {
    const server = installFakeServer({ routes: { 'POST /ai/assist': aiDown, 'POST /capture': envelope('Saved. I added 1 task.') } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="book the dentist" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith('The AI is unavailable. Saved. I added 1 task.'));
    expect(sent(server, '/capture')).toHaveLength(1);
  });

  it('a conversation too long to save says so instead of claiming it was kept', async () => {
    installFakeServer({ routes: { 'POST /ai/assist': offline(), 'POST /capture': offline() } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText={'x'.repeat(8001)} onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    expect(await screen.findByText(/too long to save in one go/)).toBeInTheDocument();
    expect(onCaptured).not.toHaveBeenCalled();
    expect(queuedCaptures()).toEqual([]);
  });

  const onDevice = 'Saved on this device. Flow sends it the next time it is open and can reach the server.';

  it('a sign-in that expired while saving keeps the words on the device', async () => {
    installFakeServer({ routes: { 'POST /capture': () => new Response('{}', { status: 401 }) } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="call the plumber" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith(onDevice));
    expect(queuedCaptures()[0]).toMatchObject({ text: 'call the plumber', source: 'app' });
  });

  it('a proxy error from the AI and the inbox keeps the request on the device', async () => {
    const gateway = (code) => () => new Response('<html>Gateway Timeout</html>', { status: code });
    installFakeServer({ routes: { 'POST /ai/assist': gateway(504), 'POST /capture': gateway(503) } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="book the dentist" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith(onDevice));
    expect(queuedCaptures()[0]).toMatchObject({ text: 'book the dentist', source: 'assist_fallback' });
  });

  it('"Save for later" works while the AI is still thinking, and its late answer is ignored', async () => {
    let answer;
    const server = installFakeServer({ routes: {
      'POST /ai/assist': () => new Promise((resolve) => { answer = resolve; }),
      'POST /capture': envelope('Saved. I kept 1 item in your inbox.'),
    } });
    const onCaptured = vi.fn();
    const onResult = vi.fn();
    render(<VoiceModal initialText="book the dentist" onClose={vi.fn()} onResult={onResult} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(screen.getByRole('button', { name: 'Thinking…' })).toBeDisabled();
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith('Saved. I kept 1 item in your inbox.'));
    await act(async () => { answer({ type: 'task', draft: { title: 'Book dentist' } }); });
    expect(onResult).not.toHaveBeenCalled();
    expect(sent(server, '/capture')).toHaveLength(1);
  });

  it('a late failure of the AI after "Save for later" saves nothing twice', async () => {
    let answer;
    const server = installFakeServer({ routes: {
      'POST /ai/assist': () => new Promise((resolve) => { answer = resolve; }),
      'POST /capture': envelope('Saved.'),
    } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="book the dentist" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalledTimes(1));
    await act(async () => { answer(aiDown()); });
    expect(sent(server, '/capture')).toHaveLength(1);
    expect(onCaptured).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Could not reach the AI model')).toBeNull();
  });

  it('offline, "Save for later" keeps it on the device and says so', async () => {
    speech.getSpeakReplies.mockReturnValue(true);
    installFakeServer({ routes: { 'POST /capture': offline() } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="call the plumber" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith(onDevice));
    expect(speech.speak).toHaveBeenCalledWith(onDevice);
    expect(queuedCaptures()).toHaveLength(1);
    expect(queuedCaptures()[0]).toMatchObject({ text: 'call the plumber', source: 'app' });
  });

  it('offline, an AI request is kept on the device instead of failing', async () => {
    installFakeServer({ routes: { 'POST /ai/assist': offline(), 'POST /capture': offline() } });
    const onCaptured = vi.fn();
    render(<VoiceModal initialText="book the dentist" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith(onDevice));
    expect(queuedCaptures()).toHaveLength(1);
    expect(queuedCaptures()[0]).toMatchObject({ text: 'book the dentist', source: 'assist_fallback' });
    expect(screen.queryByText('Failed to fetch')).toBeNull();
  });
});

describe('<VoiceModal> where the words came from', () => {
  const envelope = { ok: true, spoken: 'Saved.', capture: { id: 'c1', status: 'pending', duplicate: false }, conversation_id: null, results: [], schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null };
  const aiDown = () => new Response(JSON.stringify({ error: 'Could not reach the AI model' }), { status: 502 });
  const captured = (server) => server.calls.filter((c) => c.method === 'POST' && c.path === '/capture').map((c) => c.body);
  const saveForLater = () => userEvent.click(screen.getByRole('button', { name: 'Save for later' }));

  it('words heard by the device are saved as spoken', async () => {
    const server = installFakeServer({ routes: { 'POST /capture': envelope } });
    setPlatform({ speech: { available: vi.fn().mockResolvedValue(true), listen: vi.fn().mockResolvedValue('buy oat milk'), stop: vi.fn() } });
    const onCaptured = vi.fn();
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await screen.findByText(/device's speech recognition/);
    await tapToSpeak();
    await waitFor(() => expect(textBox()).toHaveValue('buy oat milk'));
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalled());
    expect(captured(server)[0]).toMatchObject({ text: 'buy oat milk', source: 'voice' });
  });

  it('words written down by Whisper are saved as spoken', async () => {
    const server = installFakeServer({ routes: { 'POST /ai/transcribe': { text: 'renew the passport' }, 'POST /capture': envelope } });
    const Voice = await loadVoice();
    const onCaptured = vi.fn();
    render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await tapToSpeak();
    await stop();
    await waitFor(() => expect(textBox()).toHaveValue('renew the passport'));
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalled());
    expect(captured(server)[0]).toMatchObject({ source: 'voice' });
  });

  it('words heard by the browser are saved as spoken', async () => {
    const server = installFakeServer({ routes: { 'POST /capture': envelope } });
    const Voice = await loadVoice({ recorder: null, speechRecognition: FakeSR });
    const onCaptured = vi.fn();
    render(<Voice onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await tapToSpeak();
    act(() => FakeSR.last.onresult({ resultIndex: 0, results: [result('feed the cat', true)] }));
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalled());
    expect(captured(server)[0]).toMatchObject({ source: 'voice' });
  });

  it('typed words are saved as typed, also after the spoken ones were deleted', async () => {
    const server = installFakeServer({ routes: { 'POST /capture': envelope } });
    setPlatform({ speech: { available: vi.fn().mockResolvedValue(true), listen: vi.fn().mockResolvedValue('wrong words'), stop: vi.fn() } });
    const onCaptured = vi.fn();
    render(<VoiceModal onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await screen.findByText(/device's speech recognition/);
    await tapToSpeak();
    await waitFor(() => expect(textBox()).toHaveValue('wrong words'));
    await userEvent.clear(textBox());
    await userEvent.type(textBox(), 'water the plants');
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalled());
    expect(captured(server)[0]).toMatchObject({ text: 'water the plants', source: 'app' });
  });

  it('shared text is saved as shared, even after it was edited', async () => {
    const server = installFakeServer({ routes: { 'POST /capture': envelope } });
    const onCaptured = vi.fn();
    render(<VoiceModal shared initialText="article about sourdough" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.type(textBox(), ' to read');
    await saveForLater();
    await waitFor(() => expect(onCaptured).toHaveBeenCalled());
    expect(captured(server)[0]).toMatchObject({ text: 'article about sourdough to read', source: 'share' });
  });

  it('shared text kept because the AI is down is still marked as shared', async () => {
    const server = installFakeServer({ routes: { 'POST /ai/assist': aiDown, 'POST /capture': envelope } });
    const onCaptured = vi.fn();
    render(<VoiceModal shared initialText="article about sourdough" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalled());
    expect(captured(server)[0]).toMatchObject({ text: 'article about sourdough', source: 'share' });
  });
});

describe('<VoiceModal> a recording that could not be written down', () => {
  const kept = () => JSON.parse(localStorage.getItem('flow_voice_recording') || 'null');
  const tryAgain = () => userEvent.click(screen.getByRole('button', { name: 'Try again' }));

  it('is kept on the device, and Try again sends the same recording again', async () => {
    let down = true;
    const server = installFakeServer({ routes: { 'POST /ai/transcribe': () => (down ? fail(502, 'Whisper is not answering')() : { text: 'renew the passport' }) } });
    const Voice = await loadVoice();
    render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
    await tapToSpeak();
    await stop();
    expect(await screen.findByText('Whisper is not answering')).toBeInTheDocument();
    expect(screen.getByText('The recording is kept on this device until it is written down or you discard it. Try again, or type what you said.')).toBeInTheDocument();
    expect(kept()).not.toBeNull();
    down = false;
    await tryAgain();
    await waitFor(() => expect(textBox()).toHaveValue('renew the passport'));
    const uploads = server.calls.filter((c) => c.path === '/ai/transcribe');
    expect(uploads).toHaveLength(2);
    expect(uploads[1].body.size).toBe(uploads[0].body.size);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(kept()).toBeNull();
  });

  it('offline, it is kept and the words can be typed and saved instead', async () => {
    installFakeServer({ routes: { 'POST /ai/transcribe': offline(), 'POST /capture': { ok: true, spoken: 'Saved.', capture: { id: 'c1' } } } });
    const Voice = await loadVoice();
    const onCaptured = vi.fn();
    render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await tapToSpeak();
    await stop();
    expect(await screen.findByText('Could not reach the server to write the recording down.')).toBeInTheDocument();
    await userEvent.type(textBox(), 'renew the passport');
    await userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith('Saved.'));
    expect(kept()).not.toBeNull(); // only Discard or a transcript removes it
  });

  it('an ended sign-in leads to signing in, and the recording waits on the device', async () => {
    localStorage.setItem('flow_token', 'old');
    installFakeServer({ routes: { 'POST /ai/transcribe': () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }) } });
    const unauthorized = vi.fn();
    window.addEventListener('flow:unauthorized', unauthorized);
    try {
      const Voice = await loadVoice();
      render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
      await tapToSpeak();
      await stop();
      await waitFor(() => expect(unauthorized).toHaveBeenCalledOnce());
      expect(localStorage.getItem('flow_token')).toBeNull();
      expect(kept()).not.toBeNull();
    } finally {
      window.removeEventListener('flow:unauthorized', unauthorized);
    }
  });

  it('a recording kept from before is offered when the dialog opens, and Discard recording forgets it', async () => {
    const at = new Date(2026, 11, 10, 14, 5).getTime();
    localStorage.setItem('flow_voice_recording', JSON.stringify({ type: 'audio/webm', at, data: btoa('x'.repeat(4000)) }));
    const server = installFakeServer({ routes: { 'POST /ai/transcribe': { text: 'renew the passport' } } });
    const Voice = await loadVoice();
    const { unmount } = render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
    const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    expect(screen.getByText(`A recording from ${time} has not been written down yet.`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Discard recording' }));
    expect(screen.queryByText(/has not been written down/)).toBeNull();
    expect(kept()).toBeNull();
    expect(server.calls.some((c) => c.path === '/ai/transcribe')).toBe(false);
    unmount();

    localStorage.setItem('flow_voice_recording', JSON.stringify({ type: 'audio/webm', at, data: btoa('x'.repeat(4000)) }));
    render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
    await tryAgain();
    await waitFor(() => expect(textBox()).toHaveValue('renew the passport'));
    expect(kept()).toBeNull();
  });

  it('when the device cannot store it, it says the recording lasts only while the dialog is open', async () => {
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === 'flow_voice_recording') throw new DOMException('full', 'QuotaExceededError');
      return setItem.call(this, key, value);
    });
    let down = true;
    installFakeServer({ routes: { 'POST /ai/transcribe': () => (down ? fail(502, 'Whisper is not answering')() : { text: 'renew the passport' }) } });
    const Voice = await loadVoice();
    render(<Voice whisperEnabled onClose={vi.fn()} onResult={vi.fn()} />);
    await tapToSpeak();
    await stop();
    expect(await screen.findByText('The recording is kept only while this dialog is open. Try again, or type what you said.')).toBeInTheDocument();
    down = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(textBox()).toHaveValue('renew the passport'));
  });
});

describe('<VoiceModal> the rule first (a server from 9a on, can.assistant)', () => {
  const NOT_COMMAND = { ok: true, not_command: true, capture: null, results: [], spoken: '' };
  const said = (spoken, results = [], over = {}) => ({
    ok: true, spoken, capture: { id: 'c9', status: 'processed', duplicate: false }, conversation_id: null, results,
    schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null, ...over,
  });
  const NEXT = said('Start ‘Write report’ now. It is planned until 3 PM.', [{ type: 'answer', action: 'found', topic: 'next_action', items: [{ type: 'task', id: 't1', title: 'Write report' }] }]);
  const DEFERRED = said('‘Write report’ will not be planned before Friday. Say ‘undo that’ to go back.', [{
    type: 'answer', action: 'updated', topic: 'task_defer', items: [],
    data: { task_id: 't1', journal: { id: 'j1', summary: '‘Write report’ not before Friday 18 December', undoable: true } },
  }]);
  const sent = (server, path) => server.calls.filter((c) => c.method === 'POST' && c.path === path);
  const ask = async (words) => {
    await userEvent.type(screen.getByRole('textbox'), words);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
  };

  it('a sentence the rule knows is answered without /ai/assist being called, and read out when replies are spoken', async () => {
    speech.getSpeakReplies.mockReturnValue(true);
    const server = installFakeServer({ routes: { 'POST /say': NEXT, 'POST /ai/assist': { type: 'answer', answer: 'x' } } });
    const onChanged = vi.fn();
    const onResult = vi.fn();
    render(<VoiceModal canAssistant onChanged={onChanged} onClose={vi.fn()} onResult={onResult} />);
    await ask('what should I do now');
    expect(await screen.findByText('Start ‘Write report’ now. It is planned until 3 PM.')).toHaveClass('chat-msg', 'assistant');
    expect(screen.getByText('what should I do now')).toHaveClass('chat-msg', 'user');
    expect(sent(server, '/say')[0].body).toEqual({ text: 'what should I do now', source: 'app', only: 'command' });
    expect(sent(server, '/ai/assist')).toHaveLength(0);
    expect(speech.speak).toHaveBeenCalledWith('Start ‘Write report’ now. It is planned until 3 PM.');
    expect(onChanged).not.toHaveBeenCalled(); // a reading changes nothing
    expect(onResult).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('one it does not know goes on as before, and the model is never sent what the rule answered', async () => {
    const replies = [NEXT, NOT_COMMAND];
    const server = installFakeServer({ routes: { 'POST /say': () => replies.shift(), 'POST /ai/assist': { type: 'task', draft: { title: 'Gym' } } } });
    const onResult = vi.fn();
    render(<VoiceModal canAssistant onChanged={vi.fn()} onClose={vi.fn()} onResult={onResult} />);
    await ask('what should I do now');
    await screen.findByText(/Start ‘Write report’ now/);
    await userEvent.type(screen.getByRole('textbox'), 'gym every weekday at 7am');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith({ type: 'task', draft: { title: 'Gym' } }));
    expect(sent(server, '/say')[1].body).toEqual({ text: 'gym every weekday at 7am', source: 'app', only: 'command' });
    expect(sent(server, '/ai/assist')[0].body.messages).toEqual([{ role: 'user', content: 'gym every weekday at 7am' }]);
  });

  it('a write shows Undo on its line and the lists are loaded again; Undo takes it back and says so', async () => {
    const server = installFakeServer({ routes: { 'POST /say': DEFERRED, 'POST /journal/j1/undo': { journal: { id: 'j2' }, undone: [], notes: [], schedule: null } } });
    const onChanged = vi.fn();
    render(<VoiceModal canAssistant onChanged={onChanged} onClose={vi.fn()} onResult={vi.fn()} />);
    await ask('move that to Friday');
    expect(await screen.findByText(/will not be planned before Friday/)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Taken back')).toBeInTheDocument();
    expect(sent(server, '/journal/j1/undo')).toHaveLength(1);
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('with nobody told of changes, a write is still answered and can be undone', async () => {
    installFakeServer({ routes: { 'POST /say': DEFERRED, 'POST /journal/j1/undo': { journal: { id: 'j2' }, undone: [], notes: [], schedule: null } } });
    render(<VoiceModal canAssistant onClose={vi.fn()} onResult={vi.fn()} />);
    await ask('move that to Friday');
    expect(await screen.findByText(/will not be planned before Friday/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Taken back')).toBeInTheDocument();
  });

  it('an undo the server refuses says why, and offline says nothing was changed', async () => {
    const replies = [fail(409, 'Not taken back: ‘Write report’ was changed after it. Nothing was changed.'), offline()];
    installFakeServer({ routes: { 'POST /say': DEFERRED, 'POST /journal/j1/undo': (req) => replies.shift()(req) } });
    const onChanged = vi.fn();
    const { unmount } = render(<VoiceModal canAssistant onChanged={onChanged} onClose={vi.fn()} onResult={vi.fn()} />);
    await ask('move that to Friday');
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Not taken back: ‘Write report’ was changed after it. Nothing was changed.')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
    unmount();
    render(<VoiceModal canAssistant onChanged={onChanged} onClose={vi.fn()} onResult={vi.fn()} />);
    await ask('move that to Friday');
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
  });

  it('a memory said is a write too: its line rides on the memory result', async () => {
    installFakeServer({ routes: { 'POST /say': said('Remembered.', [{ type: 'memory', id: 'm1', action: 'created', kind: 'note', data: { journal: { id: 'j1', summary: 'A note remembered', undoable: true } } }]) } });
    const onChanged = vi.fn();
    render(<VoiceModal canAssistant onChanged={onChanged} onClose={vi.fn()} onResult={vi.fn()} />);
    await ask('remember that the stopcock is under the sink');
    expect(await screen.findByText('Remembered.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  describe('Save for later tries the rule first (Decision 2, taken by default)', () => {
    const NOT = { ok: true, not_command: true, capture: null, results: [], spoken: '' };
    const KEPT = { ok: true, spoken: 'Saved. I added 1 task.', capture: { id: 'c1', status: 'processed', duplicate: false }, results: [] };
    const saveIt = () => userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    afterEach(() => { vi.unstubAllGlobals(); });

    it('a command is carried out and said where a kept thought is said; nothing is kept as a thought', async () => {
      const server = installFakeServer({ routes: { 'POST /say': DEFERRED, 'POST /capture': KEPT } });
      const onCaptured = vi.fn();
      const onChanged = vi.fn();
      render(<VoiceModal canAssistant initialText="move report to friday" onChanged={onChanged} onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
      await saveIt();
      await waitFor(() => expect(onCaptured).toHaveBeenCalledWith('‘Write report’ will not be planned before Friday. Say ‘undo that’ to go back.'));
      expect(sent(server, '/say')[0].body).toEqual({ text: 'move report to friday', source: 'app', only: 'command' });
      expect(sent(server, '/capture')).toHaveLength(0);
      expect(onChanged).toHaveBeenCalledTimes(1);
    });

    it('no command: kept as before; a question asked stays in the dialog with its buttons', async () => {
      const options = [{ n: 1, type: 'task', id: 't3', title: 'Report draft' }, { n: 2, type: 'task', id: 't9', title: 'Report review' }];
      const question = said('Which one: ‘Report draft’ or ‘Report review’? Say ‘the first one’ or ‘the second one’.', [],
        { follow_up: { question: 'Which one?', expects: 'choice', until: Date.now() + 120000, options } });
      const replies = [NOT, question];
      const server = installFakeServer({ routes: { 'POST /say': () => replies.shift(), 'POST /capture': KEPT } });
      const onCaptured = vi.fn();
      render(<VoiceModal canAssistant initialText="order a cable" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
      await saveIt();
      await waitFor(() => expect(onCaptured).toHaveBeenCalledWith('Saved. I added 1 task.'));
      expect(sent(server, '/capture')[0].body).toMatchObject({ text: 'order a cable' });
      cleanup();
      onCaptured.mockClear();
      render(<VoiceModal canAssistant initialText="start working on report" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
      await saveIt();
      expect(await screen.findByRole('button', { name: 'Report draft' })).toBeInTheDocument();
      expect(onCaptured).not.toHaveBeenCalled();
      expect(sent(server, '/capture')).toHaveLength(1);
    });

    it('offline, shared text, or an older server: kept as before, the rule not asked', async () => {
      const server = installFakeServer({ routes: { 'POST /say': DEFERRED, 'POST /capture': KEPT } });
      const onCaptured = vi.fn();
      vi.stubGlobal('navigator', { ...navigator, onLine: false });
      render(<VoiceModal canAssistant initialText="move report to friday" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
      await saveIt();
      await waitFor(() => expect(onCaptured).toHaveBeenCalled());
      vi.unstubAllGlobals();
      cleanup();
      render(<VoiceModal canAssistant shared initialText="move report to friday" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
      await saveIt();
      await waitFor(() => expect(onCaptured).toHaveBeenCalledTimes(2));
      cleanup();
      render(<VoiceModal initialText="move report to friday" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
      await saveIt();
      await waitFor(() => expect(onCaptured).toHaveBeenCalledTimes(3));
      expect(sent(server, '/say')).toHaveLength(0);
    });
  });

  it('fewer things to read: a line with Undo, or a question with its buttons, is shown without the words that say the same; spoken, they are kept', async () => {
    speech.getSpeakReplies.mockReturnValue(true);
    const options = [{ n: 1, type: 'task', id: 't3', title: 'Report draft' }, { n: 2, type: 'task', id: 't9', title: 'Report review' }];
    const question = said('Which one: ‘Report draft’ or ‘Report review’? Say ‘the first one’ or ‘the second one’.',
      [{ type: 'answer', action: 'none', topic: 'focus_start', items: [], data: { asked: true } }],
      { follow_up: { question: 'Which one?', expects: 'choice', until: Date.now() + 120000, options } });
    const lapsedQuestion = said('Which one: ‘A’ or ‘B’? Say ‘the first one’ or ‘the second one’.', [{ type: 'answer', action: 'none', topic: 'focus_start', items: [] }]);
    const replies = [DEFERRED, question, lapsedQuestion];
    installFakeServer({ routes: { 'POST /say': () => replies.shift() } });
    render(<VoiceModal canAssistant onChanged={vi.fn()} onClose={vi.fn()} onResult={vi.fn()} />);
    await ask('move report to friday');
    const deferred = (await screen.findByText(/will not be planned before Friday/)).closest('.chat-msg');
    expect(deferred).toHaveTextContent(/^‘Write report’ will not be planned before Friday\.\s*Undo$/);
    expect(speech.speak).toHaveBeenCalledWith('‘Write report’ will not be planned before Friday. Say ‘undo that’ to go back.');
    await userEvent.type(screen.getByRole('textbox'), 'start working on report');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    expect(await screen.findByText('Which one: ‘Report draft’ or ‘Report review’?')).toHaveClass('chat-msg', 'assistant');
    expect(speech.speak).toHaveBeenLastCalledWith('Which one: ‘Report draft’ or ‘Report review’? Say ‘the first one’ or ‘the second one’.');
    // Without buttons (no follow_up the page can read) the words stay.
    await userEvent.type(screen.getByRole('textbox'), 'start working on a');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    expect(await screen.findByText('Which one: ‘A’ or ‘B’? Say ‘the first one’ or ‘the second one’.')).toBeInTheDocument();
  });

  it('a question shows its options; a button answers it with the words the rule reads, and the thread shows the title', async () => {
    const options = [{ n: 1, type: 'task', id: 't3', title: 'Report draft' }, { n: 2, type: 'task', id: 't9', title: 'Report review' }];
    const question = said('Which one: ‘Report draft’ or ‘Report review’? Say ‘the first one’ or ‘the second one’.',
      [{ type: 'answer', action: 'none', topic: 'focus_start', items: [], data: { asked: true } }],
      { follow_up: { question: 'Which one?', expects: 'choice', until: Date.now() + 120000, options, extra: 'a newer field' } });
    const started = said('Started ‘Report review’.', [{ type: 'answer', action: 'updated', topic: 'focus_start', items: [], data: { journal: { id: 'j5', summary: 'Started ‘Report review’', undoable: true } } }]);
    const replies = [question, started];
    const server = installFakeServer({ routes: { 'POST /say': () => replies.shift() } });
    const onChanged = vi.fn();
    render(<VoiceModal canAssistant onChanged={onChanged} onClose={vi.fn()} onResult={vi.fn()} />);
    await ask('start working on report');
    expect(await screen.findByText(/Which one: ‘Report draft’ or ‘Report review’\?/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Report draft' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Never mind' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Report review' }));
    expect(await screen.findByText('Started ‘Report review’.')).toBeInTheDocument();
    expect(sent(server, '/say')[1].body).toEqual({ text: 'the second one', source: 'app', only: 'command' });
    expect(screen.getByText('Report review')).toHaveClass('chat-msg', 'user');
    expect(screen.queryByRole('button', { name: 'Report draft' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Never mind' })).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('review M3: options of one title show what tells them apart; an older server\'s options without it show the title', async () => {
    const options = [{ n: 1, type: 'task', id: 't1', title: 'Book flights', detail: 'in ‘Garden’' }, { n: 2, type: 'task', id: 't2', title: 'Book flights', detail: 'with no project' }];
    const question = said('Which one: ‘Book flights’ (in ‘Garden’) or ‘Book flights’ (with no project)? Say ‘the first one’ or ‘the second one’.',
      [{ type: 'answer', action: 'none', topic: 'focus_start', items: [], data: { asked: true } }],
      { follow_up: { question: 'Which one?', expects: 'choice', until: Date.now() + 120000, options } });
    const replies = [question, said('Started ‘Book flights’.')];
    const server = installFakeServer({ routes: { 'POST /say': () => replies.shift() } });
    render(<VoiceModal canAssistant onChanged={vi.fn()} onClose={vi.fn()} onResult={vi.fn()} />);
    await ask('start working on book flights');
    expect(await screen.findByRole('button', { name: 'Book flights (in ‘Garden’)' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Book flights (with no project)' }));
    expect(await screen.findByText('Started ‘Book flights’.')).toBeInTheDocument();
    expect(sent(server, '/say')[1].body.text).toBe('the second one');
    expect(screen.getByText('Book flights (with no project)')).toHaveClass('chat-msg', 'user');
  });

  it('review M9: a button whose answer is refused, or not read as an answer, says the question is closed and sends nothing else', async () => {
    const options = [1, 2].map((n) => ({ n, type: 'task', id: `t${n}`, title: `Report ${n}` }));
    const question = () => said('Which one?', [{ type: 'answer', action: 'none', topic: 'focus_start', items: [], data: { asked: true } }],
      { follow_up: { question: 'Which one?', expects: 'choice', until: Date.now() + 120000, options } });
    const replies = [question(), { not_command: true }, question(), fail(500, 'boom')()];
    const server = installFakeServer({ routes: { 'POST /say': () => replies.shift() } });
    render(<VoiceModal canAssistant onChanged={vi.fn()} onClose={vi.fn()} onResult={vi.fn()} onCaptured={vi.fn()} />);
    await ask('start working on report');
    await userEvent.click(await screen.findByRole('button', { name: 'Report 2' }));
    expect(await screen.findByText('That question is no longer open. Nothing was changed.')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox'), 'start working on report');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Report 1' }));
    await waitFor(() => expect(screen.getAllByText('That question is no longer open. Nothing was changed.')).toHaveLength(2));
    expect(sent(server, '/say')).toHaveLength(4);
    expect(sent(server, '/ai/assist')).toHaveLength(0);
    expect(sent(server, '/capture')).toHaveLength(0);
  });

  it('Never mind answers the question; a third option is "the third one"; a lapsed question sends nothing', async () => {
    const options = [1, 2, 3].map((n) => ({ n, type: 'task', id: `t${n}`, title: `Report ${n}` }));
    const question = (until) => said('Which one?', [{ type: 'answer', action: 'none', topic: 'focus_start', items: [], data: { asked: true } }],
      { follow_up: { question: 'Which one?', expects: 'choice', until, options } });
    const replies = [question(Date.now() + 120000), said('OK. Nothing was changed.', [{ type: 'answer', action: 'none', topic: 'focus_start', items: [] }]),
      question(Date.now() + 120000), said('Started ‘Report 3’.'), question(Date.now() - 1)];
    const server = installFakeServer({ routes: { 'POST /say': () => replies.shift() } });
    render(<VoiceModal canAssistant onChanged={vi.fn()} onClose={vi.fn()} onResult={vi.fn()} />);
    await ask('start working on report');
    await userEvent.click(await screen.findByRole('button', { name: 'Never mind' }));
    expect(await screen.findByText('OK. Nothing was changed.')).toBeInTheDocument();
    expect(sent(server, '/say')[1].body.text).toBe('never mind');
    await userEvent.type(screen.getByRole('textbox'), 'start working on report');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Report 3' }));
    expect(await screen.findByText('Started ‘Report 3’.')).toBeInTheDocument();
    expect(sent(server, '/say')[3].body.text).toBe('the third one');
    await userEvent.type(screen.getByRole('textbox'), 'start working on report');
    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Report 1' }));
    expect(await screen.findByText('That question is no longer open. Nothing was changed.')).toBeInTheDocument();
    expect(sent(server, '/say')).toHaveLength(5);
    expect(screen.queryByRole('button', { name: 'Report 2' })).toBeNull();
  });

  it('shared text is never sent as a command', async () => {
    const server = installFakeServer({ routes: { 'POST /say': NEXT, 'POST /ai/assist': { type: 'task', draft: { title: 'Read it' } } } });
    const onResult = vi.fn();
    render(<VoiceModal canAssistant shared initialText="what should I do now" onChanged={vi.fn()} onClose={vi.fn()} onResult={onResult} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await waitFor(() => expect(onResult).toHaveBeenCalled());
    expect(sent(server, '/say')).toHaveLength(0);
  });

  it('an older server: the dialog as before, and no /say', async () => {
    const server = installFakeServer({ routes: { 'POST /say': () => { throw new Error('an older server has no /say for the dialog'); }, 'POST /ai/assist': { type: 'task', draft: { title: 'Gym' } } } });
    const onResult = vi.fn();
    render(<VoiceModal onClose={vi.fn()} onResult={onResult} />);
    await ask('what should I do now');
    await waitFor(() => expect(onResult).toHaveBeenCalled());
    expect(server.calls.some((c) => c.path === '/say')).toBe(false);
  });

  it('offline: the words are kept as before; a server error goes on to the model', async () => {
    installFakeServer({ routes: { 'POST /say': offline(), 'POST /ai/assist': offline(), 'POST /capture': offline() } });
    const onCaptured = vi.fn();
    const { unmount } = render(<VoiceModal canAssistant onChanged={vi.fn()} onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await ask('move that to tomorrow');
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith('Saved on this device. Flow sends it the next time it is open and can reach the server.'));
    expect(queuedCaptures()[0]).toMatchObject({ text: 'move that to tomorrow', source: 'assist_fallback' });
    unmount();
    const server = installFakeServer({ routes: { 'POST /say': fail(500, 'Could not do that'), 'POST /ai/assist': { type: 'task', draft: { title: 'x' } } } });
    const onResult = vi.fn();
    render(<VoiceModal canAssistant onChanged={vi.fn()} onClose={vi.fn()} onResult={onResult} />);
    await ask('what should I do now');
    await waitFor(() => expect(onResult).toHaveBeenCalled());
    expect(sent(server, '/ai/assist')).toHaveLength(1);
  });

  it('"Save for later" while the rule is asked drops its late answer', async () => {
    let release;
    installFakeServer({ routes: { 'POST /say': () => new Promise((r) => { release = () => r(NEXT); }), 'POST /capture': said('Saved.') } });
    const onCaptured = vi.fn();
    render(<VoiceModal canAssistant onChanged={vi.fn()} onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await ask('what should I do now');
    await userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith('Saved.'));
    await act(async () => release());
    expect(screen.queryByText(/Start ‘Write report’ now/)).toBeNull();
  });
});

describe('<VoiceModal> Remember this, for shared text (a server from 9a on, can.memory)', () => {
  const sent = (server, path) => server.calls.filter((c) => c.method === 'POST' && c.path === path);
  const remember = () => userEvent.click(screen.getByRole('button', { name: 'Remember this' }));

  it('shared text is remembered in one tap, as shared, and what was held on the device is let go', async () => {
    const key = 'held1';
    localStorage.setItem('flow_capture_queue', JSON.stringify([{ text: 'The tide tables are on page 4', source: 'share', key, queued_at: 1, review: true }]));
    const server = installFakeServer({ routes: { 'POST /memories': { memory: { id: 'm1' }, journal: { id: 'j1', summary: 'A note remembered', undoable: true } } } });
    const onCaptured = vi.fn();
    render(<VoiceModal canMemory shared held={key} initialText="The tide tables are on page 4" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await remember();
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith('Remembered.'));
    expect(sent(server, '/memories')[0].body).toEqual({ text: 'The tide tables are on page 4', source: 'share' });
    expect(queuedCaptures()).toHaveLength(0);
  });

  it('offline, it is saved for later as a thought, with a line saying so', async () => {
    installFakeServer({ routes: { 'POST /memories': offline(), 'POST /capture': offline() } });
    const onCaptured = vi.fn();
    render(<VoiceModal canMemory shared initialText="The tide tables are on page 4" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await remember();
    await waitFor(() => expect(onCaptured).toHaveBeenCalledWith('Not remembered: Flow could not reach the server. Saved on this device. Flow sends it the next time it is open and can reach the server.'));
    expect(queuedCaptures()[0]).toMatchObject({ text: 'The tide tables are on page 4', source: 'share' });
  });

  it('a refusal is shown and the dialog stays', async () => {
    installFakeServer({ routes: { 'POST /memories': fail(400, 'Text is too long') } });
    const onCaptured = vi.fn();
    render(<VoiceModal canMemory shared initialText="x" onClose={vi.fn()} onResult={vi.fn()} onCaptured={onCaptured} />);
    await remember();
    expect(await screen.findByText('Text is too long')).toBeInTheDocument();
    expect(onCaptured).not.toHaveBeenCalled();
  });

  it('only for shared text, with an inbox, on a server that has memory', () => {
    installFakeServer();
    const { rerender } = render(<VoiceModal canMemory initialText="x" onClose={vi.fn()} onResult={vi.fn()} onCaptured={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Remember this' })).toBeNull();
    rerender(<VoiceModal shared initialText="x" onClose={vi.fn()} onResult={vi.fn()} onCaptured={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Remember this' })).toBeNull();
    rerender(<VoiceModal canMemory shared initialText="x" onClose={vi.fn()} onResult={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Remember this' })).toBeNull();
  });
});
