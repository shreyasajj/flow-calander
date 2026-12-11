import { useEffect, useState } from 'react';
import { post, setJournalListener } from '../api.js';

const OFFER_MS = 10 * 1000;
const TAKEN_MS = 3 * 1000;
const OFFLINE = 'Flow could not reach the server. Nothing was changed.';

/**
 * The undo line (a server from 6a on): after a change this page made that can be taken back, one line
 * at the bottom — "‘Report’ deleted · Undo" — for ten seconds, longer while the pointer or the keyboard
 * is on it. One at a time: a newer change replaces it. Undo posts /journal/:id/undo; taken back, it
 * says so for three seconds and hands the reply to `onUndone`; refused, it shows the server's sentence
 * ("Not taken back: ‘Report’ was changed after it. Nothing was changed.") and offers nothing more. An
 * older server sends no journal: no line, ever.
 */
export default function UndoBar({ onUndone }) {
  // { journal, state: 'offer' | 'busy' | 'said', text? }
  const [line, setLine] = useState(null);
  const [held, setHeld] = useState(false);

  useEffect(() => {
    setJournalListener((journal) => setLine({ journal, state: 'offer' }));
    return () => setJournalListener(null);
  }, []);

  useEffect(() => {
    if (!line || held || line.state === 'busy') return undefined;
    const id = setTimeout(() => setLine(null), line.text === 'Taken back' ? TAKEN_MS : OFFER_MS);
    return () => clearTimeout(id);
  }, [line, held]);

  if (!line) return null;
  const undo = async () => {
    const { journal } = line;
    setLine({ journal, state: 'busy' });
    try {
      const reply = await post(`/journal/${journal.id}/undo`);
      setLine({ journal, state: 'said', text: 'Taken back' });
      onUndone(reply);
    } catch (e) {
      setLine({ journal, state: 'said', text: e instanceof TypeError ? OFFLINE : e.message });
    }
    // The button that held it is gone (a removed element tells no blur): the answer goes in its time.
    setHeld(false);
  };
  return (
    <div
      className="undo-bar"
      role="status"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      {line.state === 'said'
        ? line.text
        : <>{line.journal.summary} · <button type="button" className="link-btn" onClick={undo} disabled={line.state === 'busy'}>Undo</button></>}
    </div>
  );
}
