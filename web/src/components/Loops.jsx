import { useEffect, useRef, useState } from 'react';
import { get } from '../api.js';
import { describeLoopsDoubt, loopGroupTitle, describeLoopItem, moreWords } from '../utils.js';

/** One group of the answer: its name and true count, what the server listed, "and N more". */
function LoopGroup({ group, now, onOpenTask, onOpenProject }) {
  const title = loopGroupTitle(group.kind);
  const more = moreWords(group);
  return (
    <section className="loops-group" aria-label={title}>
      <div className="section-heading">{title} · {group.count}</div>
      {group.items.length > 0 && (
        <ul>
          {group.items.map((item, i) => {
            const { text, task_id: taskId, project_id: projectId } = describeLoopItem(group.kind, item, now);
            const open = taskId ? () => onOpenTask(taskId) : projectId ? () => onOpenProject(projectId) : null;
            return <li key={i}>{open ? <button type="button" className="link-btn" onClick={open}>{text}</button> : text}</li>;
          })}
        </ul>
      )}
      {more && <p className="hint">{more}</p>}
    </section>
  );
}

/**
 * "Am I forgetting anything?" (GET /open-loops, a server from 8b on, `can.loops`), beside the brief: a
 * quiet link that reads the answer when opened, each time, and closes when asked again. When the
 * answer cannot be complete its first line says why; complete, the server's sentence; then each group
 * with its count, an item opening its task's or its project's form. Nothing is read until it is asked
 * for (`asked` changes when Flow is opened to ask it, ?do=loops; `onRead` then takes the ask back); a
 * server without the route loses
 * the link. Once an item was opened from it, the next change of the data (`seen`, Today's `now`) reads it
 * again, so what was just acted on is not listed as it was.
 */
export default function Loops({ now = Date.now(), asked = 0, onRead, seen, onOpenTask, onOpenProject }) {
  const [reply, setReply] = useState(null); // null (closed) | { reading } | { note } | { answer }
  const [missing, setMissing] = useState(false);
  // Each read, and each close, takes a number: a reply lands only while its read is the last (review L4).
  const last = useRef(0);
  // An item was opened from the answer: the next change of the data (`seen`) reads it again.
  const acted = useRef(false);
  const read = async () => {
    const mine = ++last.current;
    setReply({ reading: true });
    try {
      const answer = await get('/open-loops');
      if (mine === last.current) setReply({ answer });
    } catch (e) {
      if (mine !== last.current) return undefined;
      if (e.status === 404) return setMissing(true);
      setReply({ note: e instanceof TypeError ? 'Flow could not reach the server.' : `Couldn't read it: ${e.message}` });
    }
    return undefined;
  };
  const close = () => {
    last.current += 1;
    acted.current = false;
    setReply(null);
  };
  useEffect(() => {
    if (!asked) return;
    read();
    // Read: the ask is taken back, so that Today shown again does not read it again (review M6).
    onRead?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once each time it is asked, not when the callback is made anew
  }, [asked]);
  useEffect(() => {
    if (!acted.current) return;
    acted.current = false;
    read();
  }, [seen]);
  const opened = (open) => (id) => {
    acted.current = true;
    open(id);
  };
  if (missing) return null;
  const answer = reply?.answer;
  return (
    <div className="today-loops">
      <button type="button" className="link-btn" aria-expanded={Boolean(reply)} onClick={() => (reply ? close() : read())}>Am I forgetting anything?</button>
      {reply?.reading && <p className="hint">Reading…</p>}
      {reply?.note && <p className="hint">{reply.note}</p>}
      {answer && (
        <div className="loops-answer" role="status">
          {answer.complete ? <p>{answer.said}</p> : <p className="loops-doubt">{describeLoopsDoubt(answer.unknowns)}</p>}
          {(answer.groups ?? []).map((g) => <LoopGroup key={g.kind} group={g} now={now} onOpenTask={opened(onOpenTask)} onOpenProject={opened(onOpenProject)} />)}
        </div>
      )}
    </div>
  );
}
