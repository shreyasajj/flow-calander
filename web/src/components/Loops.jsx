import { useEffect, useState } from 'react';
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
 * for (`asked` changes when Flow is opened to ask it, ?do=loops); a server without the route loses
 * the link.
 */
export default function Loops({ now = Date.now(), asked = 0, onOpenTask, onOpenProject }) {
  const [reply, setReply] = useState(null); // null (closed) | { reading } | { note } | { answer }
  const [missing, setMissing] = useState(false);
  const read = async () => {
    setReply({ reading: true });
    try {
      setReply({ answer: await get('/open-loops') });
    } catch (e) {
      if (e.status === 404) return setMissing(true);
      setReply({ note: e instanceof TypeError ? 'Flow could not reach the server.' : `Couldn't read it: ${e.message}` });
    }
    return undefined;
  };
  useEffect(() => {
    if (asked) read();
  }, [asked]);
  if (missing) return null;
  const answer = reply?.answer;
  return (
    <div className="today-loops">
      <button type="button" className="link-btn" aria-expanded={Boolean(reply)} onClick={() => (reply ? setReply(null) : read())}>Am I forgetting anything?</button>
      {reply?.reading && <p className="hint">Reading…</p>}
      {reply?.note && <p className="hint">{reply.note}</p>}
      {answer && (
        <div className="loops-answer" role="status">
          {answer.complete ? <p>{answer.said}</p> : <p className="loops-doubt">{describeLoopsDoubt(answer.unknowns)}</p>}
          {(answer.groups ?? []).map((g) => <LoopGroup key={g.kind} group={g} now={now} onOpenTask={onOpenTask} onOpenProject={onOpenProject} />)}
        </div>
      )}
    </div>
  );
}
