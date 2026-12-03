import { useEffect, useRef, useState } from 'react';
import { post, apiUrl, authHeaders } from '../api.js';
import { platform } from '../platform.js';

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
 */
export default function VoiceModal({ onClose, onResult, whisperEnabled, initialText = '' }) {
  const useWhisper = whisperEnabled && canRecord;
  const [nativeSpeech, setNativeSpeech] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [text, setText] = useState(initialText);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [messages, setMessages] = useState([]); // the conversation so far: [{ role, content }]
  const recRef = useRef(null); // SpeechRecognition instance
  const mediaRef = useRef(null); // { recorder, stream }
  const finalRef = useRef('');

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
        try {
          const res = await fetch(apiUrl('/ai/transcribe'), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': blob.type }),
            body: blob,
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `Transcription failed (${res.status})`);
          setText((t) => (t ? t + ' ' : '') + data.text);
        } catch (e) {
          setError(e.message);
        } finally {
          setTranscribing(false);
        }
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
      const result = await platform.speech.listen({ onPartial: (p) => setText((prefix + p).trim()) });
      if (result) setText((prefix + result).trim());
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

  const send = async () => { // only reachable with text: the button is disabled otherwise
    setBusy(true);
    setError('');
    const conversation = [...messages, { role: 'user', content: text.trim() }];
    try {
      const result = await post('/ai/assist', { messages: conversation });
      if (result.type === 'question') {
        setMessages([...conversation, { role: 'assistant', content: result.question }]);
        setText('');
        finalRef.current = '';
        setBusy(false);
      } else {
        onResult(result);
      }
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal voice-modal">
        <div className="modal-header">
          <h2>Ask Flow AI</h2>
          <button className="icon-btn" onClick={onClose}>✕</button>
        </div>
        {messages.length === 0 ? (
          <p className="hint">
            Describe it naturally — “finish the pricing deck for the launch sprint by Friday, about two hours”,
            “gym every weekday at 7am” or “move my dentist appointment to Thursday afternoon”.
          </p>
        ) : (
          <div className="chat">
            {messages.map((m, i) => <div key={i} className={`chat-msg ${m.role}`}>{m.content}</div>)}
          </div>
        )}
        {micSupported ? (
          <button
            className={`mic-btn ${listening ? 'listening' : ''}`}
            onClick={listening ? stop : start}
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
          onChange={(e) => { setText(e.target.value); finalRef.current = e.target.value + ' '; }}
        />
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          <span className="spacer" />
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={send} disabled={busy || transcribing || !text.trim()}>
            {busy ? 'Thinking…' : messages.length ? 'Reply' : '✨ Create with AI'}
          </button>
        </div>
      </div>
    </div>
  );
}
