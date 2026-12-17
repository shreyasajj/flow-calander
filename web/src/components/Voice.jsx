import { useEffect, useRef, useState } from 'react';
import { post, apiUrl, authHeaders, sessionEnded } from '../api.js';
import { platform } from '../platform.js';
import { speak, stopSpeaking, getSpeakReplies, setSpeakReplies } from '../speech.js';
import { captureOrQueue, notThroughYet, dropHeld, KEPT_ON_DEVICE } from '../capture.js';
import { storeRecording, storedRecording, forgetRecording } from '../recording.js';

export const PLAN_QUESTION = 'What\'s my plan today?';
const AI_DOWN = 'The AI is unavailable';
const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
// The words the rule reads as the answer to a question it asked (server naming.js `chosen`).
const ORDINALS = ['the first one', 'the second one', 'the third one'];
const LAPSED = 'That question is no longer open. Nothing was changed.';
/**
 * A reply as the thread shows it: where an Undo button or the options' buttons are shown, the sentence
 * that tells a listener to say the same is left out (fewer things to read). Spoken, it is kept.
 */
const shownWords = (spoken, undo, asking) => {
  let words = spoken;
  if (undo) words = words.replace(/\s*Say ‘undo that’[^.]*\./, '');
  if (asking) words = words.replace(/\s*Say ‘the first one’[^.]*\./, '');
  return words;
};
/** Above an answer the server marks as the model's (review B2): Flow did not check it. */
const MODEL_READING = 'The model\'s reading, not checked';
/** An option of the rule's question as a button shows it: its title, and what tells it apart from one of the same title (a server from the 9a review on). */
const optionLabel = (o) => (o.detail ? `${o.title} (${o.detail})` : o.title);

/** The journal line of a reply of POST /say that wrote something that can be taken back, or null. */
const undoableLine = (reply) => (reply.results ?? []).map((r) => r?.data?.journal).find((j) => j?.undoable === true && j.id) ?? null;
/** Whether a reply of POST /say says it changed anything (an answer that only read says found or none). */
const wrote = (reply) => (reply.results ?? []).some((r) => r && !['found', 'none'].includes(r.action));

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
 * `canAssistant` (a server from 9a on, `can.assistant`): a sentence typed or said here (never shared
 * text) is first offered to the rule (POST /say with only: "command"); one it carries out or answers
 * joins the thread, with Undo for what it changed and buttons for a question it asks, and
 * `onChanged` is told of every change. Anything else, or a request that fails, goes on as before.
 * `canMemory` (a server from 9a on, `can.memory`): shared text can be remembered word for word in one
 * tap (Remember this); out of reach, it is saved for later as a thought, and said so.
 * With the inbox, closing the dialog then saves it, and only Discard throws it away; without the
 * inbox there is nowhere to keep it, so closing ends it as before.
 */
export default function VoiceModal({ onClose, onResult, onCaptured, whisperEnabled, initialText = '', shared = false, held = null, canAssistant = false, canMemory = false, onChanged = () => {} }) {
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
  // The conversation so far: [{ role, content, kind?, rule? }]. A line of the rule's (`rule: true`) is
  // shown but never sent to the model; Flow's may hold `journal` (Undo) and `undo` (what Undo did).
  const [messages, setMessages] = useState([]);
  const [question, setQuestion] = useState(null); // the rule's question still open: follow_up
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
  // With can.assistant and a connection, the rule is asked first (Decision 2, taken by default): a
  // command it carries out is said where a kept thought is; a question it asks stays here. Shared
  // text, no connection or an older server: kept as before.
  const saveForLater = async () => {
    const ask = ++askRef.current;
    // Pressed while the words are being asked about (the rule or the model is slow): kept at once.
    const asking = busy;
    setBusy(false);
    setSaving(true);
    setError('');
    stopSpeaking();
    const words = text.trim();
    if (canAssistant && !shared && !asking && navigator.onLine !== false && await byRule(words, words, ask, true)) return setSaving(false);
    try {
      await keep(words, origin());
    } catch (e) {
      setError(e.message);
      setSaving(false);
    }
  };

  /**
   * Offer `said` to the rule (a server from 9a on). → true when the rule answered it (the thread has
   * its line), false when it is no command or the request failed: the caller goes on as before.
   * `kept` (from Save for later): an answer with no question is said through onCaptured instead.
   */
  const byRule = async (said, shown, ask, kept = false) => {
    let reply;
    try {
      reply = await post('/say', { text: said, source: origin(), only: 'command' });
    } catch {
      return false;
    }
    if (ask !== askRef.current || reply.not_command) return ask !== askRef.current;
    if (speakReplies) speak(reply.spoken);
    const journal = undoableLine(reply);
    const asking = reply.follow_up?.expects === 'choice' && Array.isArray(reply.follow_up.options) ? reply.follow_up : null;
    if (kept && !asking) {
      if (wrote(reply)) onChanged();
      onCaptured(reply.spoken);
      return true;
    }
    setMessages((m) => [...m, { role: 'user', content: shown, rule: true }, { role: 'assistant', content: shownWords(reply.spoken, journal, asking), rule: true, journal }]);
    setQuestion(asking);
    setText('');
    finalRef.current = '';
    setBusy(false);
    if (wrote(reply)) onChanged();
    return true;
  };

  /** Undo on a line of the rule's: the line says what became of it. */
  const undoLine = async (index) => {
    const mark = (undo) => setMessages((m) => m.map((line, i) => (i === index ? { ...line, undo } : line)));
    mark('busy');
    try {
      await post(`/journal/${messages[index].journal.id}/undo`);
      mark('Taken back');
      onChanged();
    } catch (e) {
      mark(e instanceof TypeError ? OFFLINE : e.message);
    }
  };

  /** A button of the rule's question: the words it reads (`said`), the option shown as what was said. */
  const choose = (said, shown) => {
    setQuestion(null);
    if (Date.now() > question.until) return setMessages((m) => [...m, { role: 'assistant', content: LAPSED, rule: true }]);
    return send(said, shown, true);
  };

  // Remember this (shared text): one tap keeps the words as they are. Out of reach, they are kept as
  // any shared text is, and the line says they were not remembered.
  const rememberShared = async () => {
    askRef.current += 1;
    setBusy(false);
    setSaving(true);
    setError('');
    stopSpeaking();
    const words = text.trim();
    try {
      await post('/memories', { text: words, source: 'share' });
      if (held) dropHeld(held);
      if (speakReplies) speak('Remembered.');
      onCaptured('Remembered.');
    } catch (e) {
      try {
        if (!notThroughYet(e)) throw e;
        const result = await captureOrQueue(words, 'share', held ?? undefined);
        onCaptured(`Not remembered: Flow could not reach the server. ${result.where === 'device' ? KEPT_ON_DEVICE : result.reply.spoken}`);
      } catch (refused) {
        setError(refused.message);
        setSaving(false);
      }
    }
  };

  // `said` is what to send; by default what's in the text box (the button is disabled without it).
  // `shown`: what the thread shows the owner said (a button's option), by default `said`.
  // `answer`: a button of the rule's question; when the rule does not take it (refused, or no longer an
  // answer), the question is closed and nothing else is sent: no model, no capture (review M9).
  const send = async (said = text.trim(), shown = said, answer = false) => {
    setBusy(true);
    setError('');
    stopSpeaking();
    setQuestion(null);
    // What the model is sent: each line's words and kind, never how the page shows it.
    const conversation = [...messages.filter((m) => !m.rule).map(({ role, content, kind }) => ({ role, content, ...(kind ? { kind } : {}) })), { role: 'user', content: said }];
    const ask = ++askRef.current;
    if (canAssistant && !shared && await byRule(said, shown, ask)) return;
    if (answer) {
      if (ask !== askRef.current) return;
      setMessages((m) => [...m, { role: 'user', content: shown, rule: true }, { role: 'assistant', content: LAPSED, rule: true }]);
      setBusy(false);
      return;
    }
    try {
      const result = await post('/ai/assist', { messages: conversation });
      if (ask !== askRef.current) return; // saved for later meanwhile
      // Read the reply out loud; it keeps playing after this dialog hands over to the review form.
      if (speakReplies) speak(result.spoken);
      if (result.type === 'question' || result.type === 'answer') {
        const reply = result.type === 'answer'
          ? { role: 'assistant', content: result.answer, kind: 'answer', ...(result.from === 'model' ? { reading: true } : {}) }
          : { role: 'assistant', content: result.question };
        setMessages((m) => [...m, { role: 'user', content: said }, reply]);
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
            {messages.map((m, i) => (
              <div key={i} className={`chat-msg ${m.role}`}>
                {m.reading && <div className="hint">{MODEL_READING}</div>}
                {m.content}
                {m.journal && !m.undo && <> <button type="button" className="link-btn" onClick={() => undoLine(i)}>Undo</button></>}
                {m.undo && m.undo !== 'busy' && <div className="hint">{m.undo}</div>}
              </div>
            ))}
            {question && (
              <div className="quick-asks">
                {question.options.slice(0, ORDINALS.length).map((o, i) => (
                  <button key={o.id} className="btn small" onClick={() => choose(ORDINALS[i], optionLabel(o))} disabled={busy || saving}>{optionLabel(o)}</button>
                ))}
                <button className="btn small" onClick={() => choose('never mind', 'Never mind')} disabled={busy || saving}>Never mind</button>
              </div>
            )}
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
          {onCaptured && shared && canMemory && (
            <button className="btn" onClick={rememberShared} disabled={saving || transcribing || !text.trim()}>Remember this</button>
          )}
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
