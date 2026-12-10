import { useEffect, useRef, useState } from 'react';
import { post, apiUrl, authHeaders, sessionEnded } from '../api.js';
import { platform } from '../platform.js';
import { speak, stopSpeaking, getSpeakReplies, setSpeakReplies } from '../speech.js';
import { captureOrQueue, notThroughYet, dropHeld, KEPT_ON_DEVICE } from '../capture.js';
import { storeRecording, storedRecording, forgetRecording } from '../recording.js';

export const PLAN_QUESTION = 'What\'s my plan today?';
const AI_DOWN = 'The AI is unavailable';

const SR = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);
const canRecord = typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';

function pickMime() {
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']) {
    if (MediaRecorder.isTypeSupported?.(m)) return m;
  }
  return '';
}

/**
 * Talk to the AI: it drafts a task or (repeating) event, proposes a change to
 * an existing event, or asks a follow-up question, which you answer here.
 * `onResult` gets the final answer: { type: 'task' | 'event', draft } or
 * { type: 'update_event', event, changes, scope }.
 * With `onCaptured`, the words can also be kept in the inbox ("Save for later"), and are kept
 * there when the AI is unavailable; `onCaptured` gets the sentence confirming it.
 * `shared`: the text arrived from another app (share sheet), so what is kept is marked as shared;
 * otherwise it is marked as spoken once the microphone supplied words, else as typed.
 * `held`: the key under which that text is already kept on this device (capture.js holdCapture).
 * With the inbox, closing the dialog then saves it, and only Discard throws it away; without the
 * inbox there is nowhere to keep it, so closing ends it as before.
 */
export default function VoiceModal({ onClose, onResult, onCaptured, whisperEnabled, initialText = '', shared = false, held = null }) {
  const useWhisper = whisperEnabled && canRecord;
  const [nativeSpeech, setNativeSpeech] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [text, setText] = useState(initialText);
  const [busy, setBusy] = useState(false); // waiting for the AI
  const [saving, setSaving] = useState(false); // "Save for later" in progress
  const [error, setError] = useState('');
  // A recording not written down yet: { blob, at, kept } (kept: stored on this device, see
  // recording.js; otherwise only in this dialog). One left from before is offered at once.
  const [recording, setRecording] = useState(() => {
    const stored = storedRecording();
    return stored && { ...stored, kept: true, earlier: true };
  });
  const [messages, setMessages] = useState([]); // the conversation so far: [{ role, content, kind? }]
  const [speakReplies, setSpeakRepliesState] = useState(getSpeakReplies);
  const recRef = useRef(null); // SpeechRecognition instance
  const mediaRef = useRef(null); // { recorder, stream }
  const finalRef = useRef('');
  const heardRef = useRef(false); // the microphone supplied some of the words
  const askRef = useRef(0); // the AI request whose answer is still wanted; "Save for later" drops it

  useEffect(() => {
    if (useWhisper || !platform.speech) return;
    platform.speech.available().then(setNativeSpeech).catch(() => {});
  }, [useWhisper]);

  useEffect(() => () => {
    // Best effort: a host's stop() may return nothing, or throw if nothing is running.
    if (platform.speech) Promise.resolve().then(() => platform.speech?.stop()).catch(() => {});
    recRef.current?.abort?.();
    mediaRef.current?.recorder?.state === 'recording' && mediaRef.current.recorder.stop();
    mediaRef.current?.stream?.getTracks().forEach((t) => t.stop());
  }, []);

  // --- Local Whisper path: record audio, transcribe on your own server ---
  const startRecording = async () => {
    setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickMime();
      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks = [];
      recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setListening(false);
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 1000) return;
        setTranscribing(true);
        // Kept before it is sent, so a failure, an ended sign-in or a restart cannot lose it.
        const at = Date.now();
        const kept = await storeRecording(blob, at);
        transcribe({ blob, at, kept });
      };
      mediaRef.current = { recorder, stream };
      recorder.start();
      setListening(true);
    } catch (e) {
      setError(e.name === 'NotAllowedError'
        ? 'Microphone access was denied. Allow it in your browser settings.'
        : `Could not start recording: ${e.message}`);
    }
  };

  const stopRecording = () => mediaRef.current?.recorder?.stop();

  // Ask the server to write `rec` down. Until it has, the recording stays (Try again).
  const transcribe = async (rec) => {
    setTranscribing(true);
    setError('');
    try {
      let res;
      try {
        res = await fetch(apiUrl('/ai/transcribe'), {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': rec.blob.type }),
          body: rec.blob,
        });
      } catch {
        throw new Error('Could not reach the server to write the recording down.');
      }
      if (res.status === 401) sessionEnded(); // as every other request: sign in again, the recording waits
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Transcription failed (${res.status})`);
      heardRef.current = true;
      setText((t) => (t ? t + ' ' : '') + data.text);
      if (rec.kept) forgetRecording();
      setRecording(null);
    } catch (e) {
      setRecording({ ...rec, earlier: false });
      setError(e.message);
    } finally {
      setTranscribing(false);
    }
  };

  const discardRecording = () => {
    forgetRecording();
    setRecording(null);
    setError('');
  };

  // --- Browser speech recognition fallback ---
  const startSR = () => {
    setError('');
    const rec = new SR();
    recRef.current = rec;
    rec.lang = navigator.language || 'en-US';
    rec.interimResults = true;
    rec.continuous = true;
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) finalRef.current += e.results[i][0].transcript + ' ';
        else interim += e.results[i][0].transcript;
      }
      heardRef.current = true;
      setText((finalRef.current + interim).trim());
    };
    rec.onerror = (e) => {
      setListening(false);
      if (e.error === 'not-allowed') setError('Microphone access was denied. Allow it in your browser settings.');
      else if (e.error !== 'aborted') setError(`Speech recognition error: ${e.error}`);
    };
    rec.onend = () => setListening(false);
    finalRef.current = text ? text + ' ' : '';
    rec.start();
    setListening(true);
  };

  const stopSR = () => {
    recRef.current?.stop();
    setListening(false);
  };

  // --- Native (Android) speech recognition, provided by the Flow app ---
  const startNative = async () => {
    setError('');
    const prefix = text ? text + ' ' : '';
    setListening(true);
    try {
      const heard = (words) => { heardRef.current = true; setText((prefix + words).trim()); };
      const result = await platform.speech.listen({ onPartial: heard });
      if (result) heard(result);
    } catch (e) {
      setError(e.message || 'Speech recognition failed');
    } finally {
      setListening(false);
    }
  };

  const stopNative = () => platform.speech.stop();

  const engine = useWhisper ? 'whisper' : nativeSpeech ? 'native' : SR ? 'browser' : null;
  const start = { whisper: startRecording, native: startNative, browser: startSR }[engine];
  const stop = { whisper: stopRecording, native: stopNative, browser: stopSR }[engine];
  const micSupported = Boolean(engine);

  const toggleSpeak = () => {
    const on = !speakReplies;
    setSpeakRepliesState(on);
    setSpeakReplies(on);
    if (!on) stopSpeaking();
  };

  /** The capture source for what is in the dialog (docs/API.md §2). */
  const origin = () => (shared ? 'share' : heardRef.current ? 'voice' : 'app');

  const discard = () => {
    stopSpeaking();
    if (held) dropHeld(held);
    onClose();
  };

  // Shared text kept on this device leaves it only by being saved or by Discard.
  const close = () => {
    if (held && onCaptured && text.trim()) return saveForLater();
    discard();
  };

  /**
   * Keep `words` in the inbox; confirms through onCaptured. With `aiDown`, says that the AI is
   * unavailable, unless the server's sentence already does. Errors are left to the caller.
   */
  const keep = async (words, source, aiDown = false) => {
    const result = await captureOrQueue(words, source, held ?? undefined);
    const spoken = result.reply?.spoken;
    const message = result.where === 'device' ? KEPT_ON_DEVICE
      : aiDown && !spoken.includes(AI_DOWN) ? `${AI_DOWN}. ${spoken}` : spoken;
    if (speakReplies) speak(message);
    onCaptured(message);
  };

  // Usable while the AI is thinking: a hung AI must not hold the words hostage. Its late answer is ignored.
  const saveForLater = async () => {
    askRef.current += 1;
    setBusy(false);
    setSaving(true);
    setError('');
    stopSpeaking();
    try {
      await keep(text.trim(), origin());
    } catch (e) {
      setError(e.message);
      setSaving(false);
    }
  };

  // `said` is what to send; by default what's in the text box (the button is disabled without it).
  const send = async (said = text.trim()) => {
    setBusy(true);
    setError('');
    stopSpeaking();
    const conversation = [...messages, { role: 'user', content: said }];
    const ask = ++askRef.current;
    try {
      const result = await post('/ai/assist', { messages: conversation });
      if (ask !== askRef.current) return; // saved for later meanwhile
      // Read the reply out loud; it keeps playing after this dialog hands over to the review form.
      if (speakReplies) speak(result.spoken);
      if (result.type === 'question' || result.type === 'answer') {
        const reply = result.type === 'answer'
          ? { role: 'assistant', content: result.answer, kind: 'answer' }
          : { role: 'assistant', content: result.question };
        setMessages([...conversation, reply]);
        setText('');
        finalRef.current = '';
        setBusy(false);
      } else {
        onResult(result);
      }
    } catch (e) {
      if (ask !== askRef.current) return; // saved for later meanwhile
      // The AI or the server is out of reach (502 from Flow: the AI is down): keep what the user
      // said (all of it, in a conversation) rather than lose it. Today's plan is not something to keep.
      if (onCaptured && notThroughYet(e) && said !== PLAN_QUESTION) {
        const words = conversation.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
        try {
          await keep(words, shared ? 'share' : 'assist_fallback', true);
          return;
        } catch { /* not kept either: show the AI's error, as without the inbox */ }
      }
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal voice-modal">
        <div className="modal-header">
          <h2>Ask Flow AI</h2>
          <div className="header-actions">
            <button
              className={`btn small speak-toggle ${speakReplies ? 'on' : ''}`}
              aria-pressed={speakReplies}
              title="Read the AI's replies out loud, e.g. while driving"
              onClick={toggleSpeak}
            >
              {speakReplies ? '🔊 Speaking replies' : '🔈 Speak replies'}
            </button>
            <button className="icon-btn" onClick={close}>✕</button>
          </div>
        </div>
        {messages.length === 0 ? (
          <>
            <p className="hint">
              Describe it naturally — “finish the pricing deck for the launch sprint by Friday, about two hours”,
              “gym every weekday at 7am”, “move my dentist appointment to Thursday afternoon” — or ask about your
              plan: “when am I free tomorrow?”
            </p>
            <div className="quick-asks">
              <button className="btn small" onClick={() => send(PLAN_QUESTION)} disabled={busy || saving}>📋 {PLAN_QUESTION}</button>
            </div>
          </>
        ) : (
          <div className="chat">
            {messages.map((m, i) => <div key={i} className={`chat-msg ${m.role}`}>{m.content}</div>)}
          </div>
        )}
        {micSupported ? (
          <button
            className={`mic-btn ${listening ? 'listening' : ''}`}
            onClick={listening ? stop : () => { stopSpeaking(); start(); }}
            disabled={transcribing}
          >
            {transcribing ? '⏳ Transcribing…' : listening ? '◼ Stop' : '🎤 Tap to speak'}
          </button>
        ) : (
          <p className="hint">Voice input isn't supported by this browser — type your request instead.</p>
        )}
        {micSupported && (
          <p className="hint engine-note">
            {engine === 'whisper'
              ? '🔒 Transcribed by your own Whisper server'
              : engine === 'native'
                ? 'Using your device\'s speech recognition'
                : 'Using this browser\'s speech recognition'}
          </p>
        )}
        <textarea
          rows={4}
          placeholder={messages.length ? 'Your answer…' : '…or type it here'}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            finalRef.current = e.target.value + ' ';
            if (!e.target.value.trim()) heardRef.current = false; // everything heard was deleted
          }}
        />
        {recording && (
          <div className="hint recording-kept">
            <p>
              {recording.earlier
                ? `A recording from ${new Date(recording.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} has not been written down yet.`
                : recording.kept
                  ? 'The recording is kept on this device until it is written down or you discard it. Try again, or type what you said.'
                  : 'The recording is kept only while this dialog is open. Try again, or type what you said.'}
            </p>
            <div className="inline-row">
              <button className="btn small" onClick={() => transcribe(recording)} disabled={transcribing}>Try again</button>
              <button className="btn small" onClick={discardRecording} disabled={transcribing}>Discard recording</button>
            </div>
          </div>
        )}
        {held && onCaptured && (
          <p className="hint">Shared with Flow and kept on this device. Closing saves it to your inbox; Discard throws it away.</p>
        )}
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          <span className="spacer" />
          <button className="btn" onClick={held && onCaptured ? discard : close}>{held && onCaptured ? 'Discard' : 'Cancel'}</button>
          {onCaptured && (
            <button className="btn" onClick={saveForLater} disabled={saving || transcribing || !text.trim()}>Save for later</button>
          )}
          <button className="btn primary" onClick={() => send()} disabled={busy || saving || transcribing || !text.trim()}>
            {busy ? 'Thinking…' : messages.length ? 'Reply' : '✨ Create with AI'}
          </button>
        </div>
      </div>
    </div>
  );
}
