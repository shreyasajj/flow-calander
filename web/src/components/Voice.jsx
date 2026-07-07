import React, { useEffect, useRef, useState } from 'react';
import { post } from '../api.js';

const SR = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);

export default function VoiceModal({ onClose, onDraft }) {
  const [listening, setListening] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const recRef = useRef(null);
  const finalRef = useRef('');

  useEffect(() => () => recRef.current?.abort?.(), []);

  const start = () => {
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

  const stop = () => {
    recRef.current?.stop();
    setListening(false);
  };

  const create = async () => {
    if (!text.trim()) return;
    setBusy(true);
    setError('');
    try {
      const { draft } = await post('/ai/task', { text: text.trim() });
      onDraft(draft);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal voice-modal">
        <div className="modal-header">
          <h2>Add task by voice</h2>
          <button className="icon-btn" onClick={onClose}>✕</button>
        </div>
        <p className="hint">
          Describe the task naturally — e.g. “I need to finish the pricing deck for the launch sprint by Friday
          afternoon, it's important, probably two hours of work.”
        </p>
        {SR ? (
          <button className={`mic-btn ${listening ? 'listening' : ''}`} onClick={listening ? stop : start}>
            {listening ? '◼ Stop listening' : '🎤 Tap to speak'}
          </button>
        ) : (
          <p className="hint">Voice input isn't supported by this browser — type your request instead.</p>
        )}
        <textarea
          rows={4}
          placeholder="…or type it here"
          value={text}
          onChange={(e) => { setText(e.target.value); finalRef.current = e.target.value + ' '; }}
        />
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          <span className="spacer" />
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={create} disabled={busy || !text.trim()}>
            {busy ? 'Thinking…' : '✨ Create with AI'}
          </button>
        </div>
      </div>
    </div>
  );
}
