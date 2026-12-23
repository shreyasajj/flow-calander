// Spoken commands answered from the calendar without a model: "what's my plan today", "what's
// next", "good morning" (which starts the day), the questions of P5: "what should I do now",
// "am I free", "do I have an hour", "can I take tonight off", "what are my deadlines", "what is
// overdue", "why that", and the commands of P6 that change something, each one act that can be
// taken back: "reset my day", "clear my evening", "undo that"; and the focus session of 6b: "start
// focus", "I'm done", "pause focus", "I'm back", "give me another hour" (resolveIntent decides
// whether such a sentence is a command now). Only a whole sentence counts, so a
// thought that merely contains such words is captured and interpreted as usual; so is one that
// names another day or a recurrence. Everything said names only what was read or done in the
// same call.
// Takes the database as an argument; never imports ./db.js; never calls a model.

import { UndoError, describeBlocked } from './undo.js';
import { theOne, offers, needsYou, repeatOne, whyOne, noneSaid, answerOne, quietByVoice } from './nudge-voice.js';
import { sayTime, midnight, dayWords, atTime, untilTime, list, q, minutesWords, capital, reasonWords } from './words.js';
import { matchProject, listWords, stateWords, keptWords, nothingNotedWords, NO_SUCH_PROJECT, manyWords, resumeView, notPlannedSaid } from './portfolio.js';
import { readResume, ProjectError, RECENT_STOP_MS, withNotPlanned } from './projects-store.js';
import { readPlan } from './plan-store.js';
import { waitSaid, waitingListWords, NO_OPEN_TASK, TWO_WAYS } from './waiting.js';
import { GROUPS } from './loops.js';
import { bare, nameFit, plainWords, decide, refersTo } from './naming.js';
import { workedWords, whichWords, optionDetails, manyWords as manyCalled, CANCELLED, GONE, dayOf, DAY_SAID, NO_SUBJECT, EVENT_SUBJECT, pastDateWords, deferWords, sameStartWords, fileWords, doneWords, deferSummary, fileSummary } from './said-words.js';
import { subjectOf } from './said-context.js';
import { upkeepSaid, upkeepFits, listWords as choreListWords, doneWords as choreDoneWords, doneBeforeWords, BEFORE_KINDS, twoFitWords } from './upkeep.js';
import { profileValues } from './profile.js';
import { LOW_WORDS, lowAgainWords, NORMAL_WORDS, easyWords } from './energy.js';
import { dayOf as ownerDay } from './day-windows.js';
import { memorySaid, foundWords, REMEMBERED, NOT_A_TASK, saysANeed, ASK_WORDS, TOO_LONG, NO_SESSION } from './memory.js';

/** "9 AM", "9:30 AM", "12 PM" (words.js): kept here for those that read it from here. */
export { sayTime };

const DAY = 24 * 60 * 60 * 1000;
const MAX_WORDS = 8;
const MAX_TITLE = 80;
const NAMED_LATER = 3;
const NAMED_ALL_DAY = 2;
const NEXT_WINDOW_DAYS = 7;

const LEADING = new Set(['hey', 'ok', 'okay', 'flow', 'please', 'actually']);

/**
 * Lower case, apostrophes removed, punctuation to spaces, spaces collapsed, a leading "hey", "ok",
 * "flow", "please" or "actually" (Phase 9) and a trailing "please" removed.
 */
export function normalizeUtterance(text) {
  const words = String(text ?? '').toLowerCase().replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
  while (words.length && LEADING.has(words[0])) words.shift();
  if (words.at(-1) === 'please') words.pop();
  return words.join(' ');
}

const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
/** A length said: digits or one to twelve, "a", "an", "half an", then minutes or hours. */
const LENGTH = `(?:\\d+|${NUMBER_WORDS.join('|')}|an?|half an) (?:minutes?|mins?|hours?|hrs?)`;
/** Longer questions: "do I have time to call the plumber". */
const LONG = 12;

/**
 * The phrasings of each intent, matched against the whole normalised sentence, in this order (the
 * first that matches wins), each with the most words it may have. Each starts with a question or a
 * request ("what's", "tell me", "read", "show", "can I", "do I"): "my plan for today" alone is
 * often the start of a thought the speech recogniser cut off, so it is captured, not answered; so
 * is a lone "why" or "morning".
 */
/** Another day or a recurrence: "tomorrow", "on Friday", "next week", "every morning". */
const OTHER_DAY = /\b(?:tomorrow|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekends?|weekdays?|week|month|year|every|each|daily|weekly|monthly|mornings|evenings|nights)\b/;

/**
 * 8a: projects and notes. A note said ("checkpoint …", "save my progress …", "note for next time …")
 * is matched before another day is looked for (a note may name one) and has no length limit; at
 * least three words follow the command, and "checkpoint" or "save my progress" alone asks for them.
 */
const CHECKPOINT = /^(?:checkpoint|save my progress|note for next time)(?: (.+))?$/;
const CHECKPOINT_ALONE = /^(?:checkpoint|save my progress)$/;
const NOTE_WORDS = 3;
/**
 * Phase 9: what was remembered, asked for (memory.js recall): any kind, or decisions only. → the
 * words to look for, read from the whole sentence.
 */
const FIND = /^(?:what do i know about|what did i say about|do i have anything on) (.+)$/;
const FIND_DECIDED = /^what did i decide about (.+)$/;
/** Phase 9: what was worked on, today or yesterday (matched before another day is a thought). */
const WORKED_ON = /^(?:(?:what was i working on|what did i work on) (today|yesterday)|what did i do (yesterday))$/;
const PROJECT_PATTERNS = [
  ['resume', /^(?:where was i|where did i leave off)(?: (?:on|with) .+)?$|^catch me up on .+$|^(?:lets )?continue where (?:we|i) left off$/, LONG],
  ['projects', /^(?:what are my projects|what am i working on|how many projects (?:do i have|are active))$/],
  ['project_pause', /^(?:pause (?:the )?project .+|put .+ on hold)$/, LONG],
  ['project_activate', /^(?:activate|resume) (?:the )?project .+$/, LONG],
];

/**
 * 8b: a wait said, and a follow-up answered "in a week". Matched before another day is looked for:
 * the day said is when to ask, and nothing else in the sentence may name one.
 */
const WAIT_WORDS = 20;
const ASK = '(?: ask me (tomorrow|in (\\d+|[a-z]+) days|in a week|next week))?';
const WAIT_ON = [new RegExp(`^(?:im|i am) waiting (?:on|for) (.+?)${ASK}$`), new RegExp(`^(.+) is waiting (?:on|for) (.+?)${ASK}$`)];
// "I have <x>" alone is ordinary speech ("I have time"): only "I have <x> back" ends a wait (review H1).
const WAIT_OVER = /^(?:(.+) (?:is back|is here|came|arrived)|i got (.+?)(?: back)?|i have (.+) back|(?:im|i am) no longer waiting (?:on|for) (.+))$/;
const NUDGE_LATER = /^(?:ask me )?in a week$/;

/**
 * Phase 9 Task 5: "that", and three changes by voice, each matched before another day is looked for
 * (the day said is the change). X is a reference ("that", "it", "this", "that one") or a name; D a
 * day said (said-words.js dayOf). Whole sentences only; at most TASK_WORDS words.
 */
const TASK_WORDS = 20;
const TASK_FORMS = [
  ['task_defer', new RegExp(`^(?:move|push|postpone|put off) (.+?) (?:to|until|till) (${DAY_SAID})$`)],
  // "Do I have time …" is a question, not a day for a task.
  ['task_defer', new RegExp(`^do (?!(?:i|you|we) )(.+?) (${DAY_SAID})$`)],
  ['task_defer', /^not (today)$/],
  ['task_file', /^(?:add|put|file|move) (.+?) (?:to|under|in|into) (?:the )?(.+?)(?: project)?$/],
  ['task_done', /^(?:mark|check) (.+?) (?:as |off as )?(?:done|finished|complete)$/],
  ['task_done', /^(?:i|ive|i have) finished (.+)$/],
  ['task_done', /^(.+) is (?:done|finished)$/],
];
/** "That's done", "it's done", "I finished it": a session's end while one is open, else the subject done. */
const DONE_SAID = /^(?:(?:thats|its|that is|it is) (?:done|finished)|i finished it)$/;

/**
 * What a sentence of TASK_FORMS says: { intent, ref (a reference word was used), name, day?, project? },
 * or null. "Not today" is the subject, tomorrow; "that's done" (DONE_SAID) the subject done.
 */
export function taskSaid(sentence) {
  if (DONE_SAID.test(sentence)) return { intent: 'task_done', ref: true, name: 'that' };
  if (sentence.split(' ').length > TASK_WORDS) return null;
  for (const [intent, pattern] of TASK_FORMS) {
    const m = sentence.match(pattern);
    if (!m) continue;
    if (intent === 'task_defer') {
      if (m[1] === 'today') return { intent, ref: true, name: 'that', day: 'tomorrow' };
      return { intent, ref: refersTo(m[1]), name: m[1], day: m[2] };
    }
    if (intent === 'task_file') return { intent, ref: refersTo(m[1]), name: m[1], project: m[2], splits: fileSplits(sentence) };
    return { intent, ref: refersTo(m[1]), name: m[1] };
  }
  return null;
}
/** The open projects a name said names whole. */
const projectsCalled = (db, name) => projectRows(db).filter((p) => OPEN_STATES.has(p.status) && nameFit(plainWords(p.name), name) === 'whole');
const FILE_INTO = new Set(['to', 'under', 'in', 'into']);
/** Every way a filing said splits into a task and a project, at each "to", "under", "in" or "into" (a title may hold one). */
function fileSplits(sentence) {
  const words = sentence.split(' ');
  const out = [];
  for (let i = 2; i < words.length - 1; i++) {
    if (!FILE_INTO.has(words[i])) continue;
    const name = words.slice(1, i).join(' ');
    const project = words.slice(i + 1).join(' ').replace(/^the /, '').replace(/ project$/, '');
    if (project) out.push({ name, project, ref: refersTo(name) });
  }
  return out;
}
/**
 * The way a filing said is read (review, flagged item 5): the last split whose task is the subject or
 * named whole and whose project is named whole, or null (a thought, as any sentence).
 */
const fileTarget = (db, said) => said.splits.findLast((x) => projectsCalled(db, x.project).length && (x.ref || tasksNamed(db, x.name, true).length)) ?? null;

/**
 * Phase 11: the last seven days, when asked; "weekly review" said bare is this, whatever is so titled
 * (Decision 19). Tried before a sentence naming another day ("this week") is left a thought.
 */
const WEEK = /^(?:how did (?:this|the|my) week go|how was my week|(?:(?:the|my) )?weekly review|review (?:my|the|this) week|(?:the|my) week in review)$/;

const PATTERNS = [
  ['plan_today', new RegExp('^(?:'
    + '(?:whats|what is) (?:my|the) (?:plan|schedule|agenda)(?:(?: for)? today)?'
    + '|what does (?:my|the) day look like(?: today)?'
    + '|tell me (?:my|the) (?:plan|schedule)(?:(?: for)? today)?'
    + '|(?:read|show)(?: me)? (?:my|the) (?:plan|schedule|agenda)(?:(?: for)? today)?'
    + '|what do i have(?: on)? today'
    + '|(?:whats|what is) on(?: for)? today'
    + ')$')],
  ['whats_next', /^(?:whats|what is|what comes|what do i have) (?:up )?next(?: today| on my (?:schedule|calendar|plan))?$/],
  // The one command that writes: the day's start, once a day. "Morning" alone does not: it is too
  // little to write on (it may be the first word of a thought the recogniser cut off).
  ['day_start', /^(?:(?:im|i am) (?:awake|up)(?: now)?|i (?:just )?woke up|good morning|(?:lets )?start (?:my|the) day|(?:im|i am) starting (?:my|the) day)$/],
  // P6: commands that change the plan, each one act. "Reset" alone, "undo" alone, "clear the gutters" are thoughts.
  ['day_reset', /^(?:(?:reset|replan|rebuild|reorganize|reorganise) (?:my|the) day|(?:reorganize|reorganise|replan|redo) the rest of (?:my|the) day|plan the rest of (?:my|the|today) (?:day )?again|plan today again)$/],
  ['undo', /^(?:undo that|undo (?:the|my) last (?:thing|change|one)|take that back|undo what you (?:just )?did|i didnt mean that|i changed my mind)$/],
  ['time_off', new RegExp('^(?:'
    + 'clear (?:my|the) (?:evening|night)'
    + '|(?:im|i am) taking (?:tonight|the evening) off'
    + '|take (?:tonight|the evening) off'
    + `|clear the next (?:hour|${LENGTH})`
    + `|(?:im|i am) taking ${LENGTH} off`
    // Phase 10: a break of the profile's length (BREAK), or with a session running, its pause.
    + '|i need a break|(?:im|i am) not ready(?: to start)?(?: yet)?'
    + ')$')],
  // Phase 10: how the day feels, said; something easy, asked.
  ['energy_low', /^(?:(?:im|i am|i feel|im feeling|i am feeling)(?: really| so| very| too)? (?:tired|exhausted|worn out|wiped out|low on energy)(?: today)?|i (?:didnt|did not) sleep (?:well|much|enough)(?: last night)?|i slept badly(?: last night)?|i have no energy(?: today)?)$/],
  ['energy_normal', /^(?:(?:im|i am) feeling (?:productive|better|rested|good)|i feel (?:productive|better|rested|good)|(?:im|i am) (?:productive|rested|full of energy)|(?:im|i am) not tired (?:anymore|any more)|back to normal)$/],
  ['easy_now', /^(?:i want(?: to do)? something (?:easy|light|small|simple)|(?:give me|whats|what is) something (?:easy|light|small|simple)(?: to do)?|(?:anything|something) easy(?: to do)?|what can i do thats easy)$/],
  // 6b: a focus session. A sentence that could be a thought ("I'm done", "I'm back", "something came
  // up") is a command only while a session is open, and a name only when it names one open task
  // (resolveIntent); "stop focus", "pause the session" always are.
  ['focus_start', new RegExp('^(?:start focus|start a focus session|start working|(?:im|i am) starting|start (?:it|that)'
    + '|(?:start|begin) (?:working on|work on) [a-z0-9 ]+|i want to work on [a-z0-9 ]+|(?:im|i am) (?:going to work|working) on [a-z0-9 ]+|let me work on [a-z0-9 ]+)$'), LONG],
  ['focus_done', /^(?:(?:im|i am) (?:done|finished)|(?:thats|its|that is|it is) (?:done|finished)|i finished it)$/],
  ['focus_stop', /^(?:(?:im|i am) stopping|stop focus|stop the session|(?:im|i am) done for now|thats enough for now)$/],
  ['focus_pause', /^(?:pause focus|pause the session|(?:im|i am) pausing|back in a (?:minute|moment))$/],
  ['focus_interrupt', /^(?:i was interrupted|i got interrupted|i have to step away|something came up)$/],
  ['focus_resume', /^(?:resume focus|(?:im|i am) back|resume the session|back to work)$/],
  ['next_action', /^(?:what should i (?:do (?:now|next|right now)|be doing(?: now| right now)?|work on(?: now| next| right now)?)|what now|what do i do (?:now|next))$/],
  ['evening_off', /^(?:(?:can|could) i (?:take|have) (?:tonight|the evening|this evening|the night) off|(?:is my evening|am i) free tonight|is (?:tonight|this evening|the evening|my evening) free)$/],
  // A length said anywhere in "do I have time to …" is the length asked about: "do I have time to
  // go out for two hours" checks two hours (without one it is `freedom`).
  ['time_for', new RegExp('^(?:'
    + `do i have (?:time for )?${LENGTH}(?: free| to spare| left)?`
    + `|(?:can|could) i (?:have|take) (?:another (?:hour|${LENGTH})|${LENGTH})(?: off| more)?`
    + `|(?:can|could) i (?:go out|head out|step out|go) for ${LENGTH}`
    + `|(?:is there room for|give me) another (?:hour|${LENGTH})`
    + `|do i have time (?:to|for) (?:[a-z0-9]+ )*${LENGTH}(?: [a-z0-9]+)*`
    + ')$'), LONG],
  ['freedom', /^(?:am i free(?: now| right now)?|how long can i keep (?:going|working)|how long do i have(?: now| left)?|how much time do i have(?: now| left)?|when do i have to stop|do i have time (?:to|for) [a-z0-9 ]+)$/, LONG],
  ['obligations', /^(?:what are my deadlines|(?:whats|what is) (?:at risk|protected|due|overdue|past due|past its date)|what do i have to do)$/],
  ['why', /^(?:why (?:that|this|now)|why are you recommending (?:this|that)|why should i do (?:that|this))$/],
  // 7b: nudges by voice. Reading always; the short answers ("not now", "got it", "let it slip", "why",
  // "quiet") only in context (resolveIntent), else they are thoughts.
  ['nudges_read', /^(?:(?:is there )?anything i should know|what did i miss)$/],
  ['nudge_repeat', /^(?:what did you (?:just )?say|say that again|repeat that)$/],
  ['nudge_why', /^why did you say that$/],
  ['why_alone', /^why$/],
  ['nudge_not_now', /^(?:not now|later)$/],
  ['nudge_ack', /^got it$/],
  ['nudge_let_slip', /^let it slip$/],
  ['quiet_on', new RegExp(`^(?:be quiet|quiet|do not disturb|dont disturb|no interruptions|quiet for ${LENGTH})$`)],
  ['quiet_off', /^(?:you can talk again|quiet off|end quiet)$/],
  // 7b: the day in brief and in review, when asked (never pushed).
  ['brief_morning', /^(?:brief me|(?:give me )?(?:the|my|a) (?:morning )?briefing|morning briefing|what does today look like)$/],
  ['brief_evening', /^(?:how did (?:today|the day|my day) go|evening review|good night|goodnight)$/],
  // 8b: the open loops and what waits, asked; a follow-up answered in context; a wait ended by name
  // (a command only when the name is one open task that waits on a person: resolveIntent).
  // Phase 9: "what is open" and "what is on my plate" ask the same.
  ['open_loops', /^(?:am i forgetting (?:anything|something)|what am i forgetting|is anything slipping|(?:what is|whats) (?:still )?open|(?:what is|whats) on my plate)$/],
  ['waiting_list', /^(?:what|who) am i waiting (?:on|for)$/],
  ['nudge_arrived', /^(?:its here|it came|it arrived|its back)$/],
  ['wait_over', WAIT_OVER, WAIT_WORDS],
  // Phase 10: what needs doing at home, asked (read only).
  ['upkeep_list', /^(?:what needs doing (?:at home|around the house)|what should i clean(?: today)?|what chores (?:are due|do i have)(?: today)?|(?:whats|what is) due at home|what needs cleaning)$/],
];
/** "Quiet until tomorrow" names another day and is still a command: it ends by itself, with the owner's day. */
const QUIET_UNTIL = /^(?:be )?quiet until tomorrow(?: morning)?$/;

/**
 * The open tasks whose normalised title is `name`, or holds it as whole words; `whole`: only those
 * the name names whole (nameFit), for a sentence that may be ordinary speech (review H1).
 */
const tasksNamed = (db, name, whole = false) => db.prepare("SELECT id, title, created_at FROM tasks WHERE status IN ('todo', 'in_progress')").all()
  .filter((t) => {
    if (whole) return nameFit(plainWords(t.title), name) === 'whole';
    const title = normalizeUtterance(t.title);
    return title === name || ` ${title} `.includes(` ${name} `);
  });
/** A sentence that asks for more of the running session. */
const EXTEND = /^(?:give me another|(?:can|could) i have another)\b/;
/** The name a "start working on …" sentence gives, or null. */
const nameOf = (sentence) => sentence.match(/^(?:(?:start|begin) (?:working on|work on)|i want to work on|(?:im|i am) (?:going to work|working) on|let me work on) (.+)$/)?.[1] ?? null;
/**
 * Whether a start names its task as ordinary speech does ("I'm working on the car", "let me work on
 * …"): then the name must be the task's whole title (review H1). "Start working on …" asks Flow.
 */
const saidInPassing = (sentence) => !/^(?:start|begin) /.test(sentence);
/** The most tasks a start by command asks about when they hold its name only in part (review M2). */
const PART_ASK = 3;
/**
 * The open tasks a start names (naming.js decide reads them): those it names whole, when any (one
 * starts, two or three are asked about, beside any that hold the name in part: review M2); with none,
 * a start by command ("start working on …") also takes one to three that hold the name in part; said
 * in passing, none. → [] when the sentence starts nothing.
 */
function startFits(db, name, sentence) {
  const whole = tasksNamed(db, name, true);
  if (whole.length || saidInPassing(sentence)) return whole;
  const part = tasksNamed(db, name);
  return part.length <= PART_ASK ? part : [];
}
/** "Put <x> on hold" is ordinary speech too: the project must be named whole (review H1). */
const ON_HOLD = /^put (?:the )?(.+) on hold$/;

/**
 * Whether a matched intent is a command now (Decision 25 of the 6b addendum), read from the
 * database: a focus sentence that could be a thought ("I'm done", "I'm back", "something came up",
 * "back in a minute") only while a session is open; a start with a name only when the name is one
 * open task; "give me another hour" and "can I have another hour" (`time_for`, without "off") are
 * an extension while a session runs. → the intent, `focus_extend`, or null (the sentence is a thought). Reads only.
 */
export function resolveIntent(db, intent, text, now = Date.now()) {
  if (!intent) return null;
  const sentence = normalizeUtterance(text);
  const open = db.prepare("SELECT f.state FROM focus_sessions f JOIN tasks t ON t.id = f.task_id WHERE f.open = 1 AND t.status IN ('todo', 'in_progress')").get();
  const nudged = NUDGE_CONTEXT.has(intent) ? nudgeIntent(db, intent, sentence, text, now, open) : undefined;
  if (nudged !== undefined) return nudged;
  // Only "give me another …" and "can (could) I have another …", never with "off" (time off is a
  // question): "is there room for another hour" is answered from the check and writes nothing.
  // Phase 9: a note said is a command wherever it goes: to a project, to a session, asked about, or
  // remembered (Decision 11). Too few words after a name: no note, a thought.
  if (intent === 'checkpoint') return checkpointSaid(db, text, now) ? intent : null;
  if (intent === 'wait_on' || intent === 'wait_over') {
    const found = waitTarget(db, intent, sentence);
    return found?.task || found?.why === 'many' ? intent : null;
  }
  if (intent === 'project_pause' && ON_HOLD.test(sentence)) return projectRows(db).some((p) => nameFit(plainWords(p.name), sentence.match(ON_HOLD)[1]) === 'whole') ? intent : null;
  // Phase 10: "I need a break" and "I'm not ready" in a session pause it; paused, they say so (review L4).
  if (intent === 'time_off' && open && BREAK.test(sentence)) return 'focus_pause';
  if (intent === 'time_for') return open?.state === 'running' && EXTEND.test(sentence) && !/\boff\b/.test(sentence) ? 'focus_extend' : intent;
  // Phase 9: a reference is always answered (even with nothing to refer to: never a thought); a name
  // only when it fits a task whole; a filing only when a project is named whole.
  // Phase 10: a chore said is one only when every part names an item whole (choresNamed).
  if (intent === 'upkeep_done') return choresNamed(db, sentence) ? intent : null;
  if (intent.startsWith('task_')) {
    const said = taskSaid(sentence);
    if (intent === 'task_file') return fileTarget(db, said) ? intent : null;
    if (said.ref || tasksNamed(db, said.name, true).length) return intent;
    // "I finished the kitchen" with no open task of that name: a chore, when it names one.
    return intent === 'task_done' && choresNamed(db, sentence) ? 'upkeep_done' : null;
  }
  // "That's done" with no session open: the subject is marked done.
  if (intent === 'focus_done' && !open && DONE_SAID.test(sentence)) return 'task_done';
  if (!intent.startsWith('focus_')) return intent;
  if (intent === 'focus_start') {
    const name = nameOf(sentence);
    return name === null || startFits(db, name, sentence).length ? intent : null;
  }
  const named = /\b(?:focus|session)\b/.test(sentence);
  return open || named ? intent : null;
}

/**
 * A chore said (upkeep.js upkeepSaid), read against the items kept: { said, fits } when every part
 * names at least one item not paused (two or more: the answer asks for the whole name); in the task
 * forms (C), only when no open task holds a part's name, whole or in part ("I finished the kitchen"
 * beside "Paint the kitchen" may be the task: review M2); else null: the sentence is what it was
 * before. A chore said in form A or B is one whatever tasks exist (review M1).
 */
function choresNamed(db, sentence) {
  const said = upkeepSaid(sentence);
  if (!said || (said.form === 'C' && said.parts.some((p) => tasksNamed(db, bare(p.name)).length))) return null;
  const fits = upkeepFits(db.prepare('SELECT id, name, paused FROM upkeep_items ORDER BY created_at, rowid').all(), said);
  return fits.every((f) => f.length) ? { said, fits } : null;
}

/**
 * Phase 10: chores said done, through deps.upkeepDone(now, ids, { at }) (upkeep-store.js markDone,
 * bound to the sentence; a time not after the stored one is left). Dated when said (deps.capturedAt,
 * never later than now). Names no task, so it sets no "that".
 */
function choreAnswer(db, text, deps) {
  const { said, fits } = choresNamed(db, normalizeUtterance(text));
  const two = said.parts.find((p, i) => fits[i].length > 1);
  if (two) return { spoken: twoFitWords(two.name === null ? two.verb : bare(two.name)), topic: 'upkeep_done', action: 'none', items: [] };
  const at = Math.min(deps.capturedAt ?? deps.now, deps.now);
  const done = deps.upkeepDone(deps.now, [...new Set(fits.map((f) => f[0].id))], { at });
  const before = done.items.filter((x) => done.skipped.includes(x.id));
  const written = done.items.filter((x) => !done.skipped.includes(x.id));
  const data = { journal: done.journal, done: written.map((x) => x.id), already: before.map((x) => x.id) };
  const { rollover } = profileValues(db);
  const today = ownerDay(deps.now, rollover);
  // Why each was left: done today; done at or after the time said (on another day); done earlier that day (review H1).
  const why = (x) => (ownerDay(x.last_done_at, rollover) === today ? 'today' : x.last_done_at >= at ? 'since' : 'that_day');
  const left = BEFORE_KINDS.map((when) => [when, before.filter((x) => why(x) === when).map((x) => x.name)]).filter(([, names]) => names.length)
    .map(([when, names]) => doneBeforeWords(names, when));
  if (!done.journal) return { spoken: `${left.join(' ')} Nothing was changed.`, topic: 'upkeep_done', action: 'none', items: [], data };
  const words = [choreDoneWords(written, today), ...left];
  return { spoken: words.join(' '), topic: 'upkeep_done', action: 'updated', items: [], data };
}

/**
 * Phase 10: low said, or normal: written only when it changes the day's level, then the next action
 * read (with the level as it now is), said after. Its items are the next action's, so "that" is the
 * task it names, as after "what should I do now".
 */
function energyAnswer(level, deps) {
  const before = deps.energy(deps.now);
  const change = level === 'low' ? !before.low : before.low;
  const journal = change ? deps.setEnergy(deps.now, level).journal : null;
  const next = nextActionAnswer(deps.today(deps.now), deps.now);
  const lead = level === 'low' ? (change ? LOW_WORDS : lowAgainWords(before.since)) : (change ? NORMAL_WORDS : null);
  return {
    spoken: lead ? `${lead} ${next.spoken}` : next.spoken,
    topic: `energy_${level}`, action: change ? 'updated' : 'none', items: next.items, data: { journal, energy: deps.energy(deps.now), next_action: next.data.next_action },
  };
}

/** The intents resolveIntent may turn into an answer to a nudge, or into a thought, by the context. */
const NUDGE_CONTEXT = new Set(['why', 'why_alone', 'nudge_not_now', 'nudge_ack', 'nudge_let_slip', 'focus_start', 'quiet_on', 'nudge_arrived', 'nudge_later']);
/** The short answers a follow-up does not offer: said to one, told what it does offer (8b). */
const NOT_FOR_FOLLOW_UP = new Set(['nudge_not_now', 'nudge_ack', 'nudge_let_slip']);

/**
 * In context or not (7b, Task 18). → the intent, another, null (a thought), or undefined (not decided
 * here: as before). "Why that" explains the one when no recommendation was asked for since it was said.
 */
function nudgeIntent(db, intent, sentence, text, now, open) {
  const one = theOne(db, now);
  if (intent === 'focus_start') return one && /^start (?:it|that)$/.test(sentence) && offers(one, 'start') ? 'nudge_start' : undefined;
  if (intent === 'quiet_on') {
    // "Quiet" alone (said as "quiet please" it is asked for): in context or in a session, else nothing
    // was said to be quiet about (D29; review L6: answered, never kept as a thought).
    const alone = sentence === 'quiet' && !/\bplease\b/i.test(text);
    return !alone || one || open ? intent : 'nudge_none';
  }
  // Out of context, a sentence that only answers what was just said ("why", "not now", "later", "got
  // it", "let it slip": D27, D29) is told nothing was said, and is not kept as a thought (review L6). A
  // longer sentence that starts with such a word ("later I'll call Sam") matches no intent: a thought.
  if (!one) {
    if (intent === 'why') return 'why';
    return intent === 'why_alone' ? 'nudge_why' : intent;
  }
  if (intent === 'why') {
    const asked = db.prepare("SELECT text FROM captures WHERE kind = 'command' AND created_at > ?").all(one.sent_at).some((c) => matchIntent(c.text) === 'next_action');
    return asked ? 'why' : 'nudge_why';
  }
  if (intent === 'why_alone') return 'nudge_why';
  if (one.kind === 'follow_up' && NOT_FOR_FOLLOW_UP.has(intent)) return intent;
  if (intent === 'nudge_not_now') return offers(one, 'not_now') || one.kind === 'last_call' ? intent : null;
  if (intent === 'nudge_let_slip') return offers(one, 'let_slip') ? intent : null;
  return intent;
}

/** The intent of a whole sentence, or null. Only a whole-sentence match counts. */
export function matchIntent(text) {
  const sentence = normalizeUtterance(text);
  if (!sentence) return null;
  const words = sentence.split(' ').length;
  if (QUIET_UNTIL.test(sentence)) return 'quiet_on';
  if (CHECKPOINT_ALONE.test(sentence)) return 'checkpoint_alone';
  const note = sentence.match(CHECKPOINT);
  if (note) return note[1] && note[1].split(' ').length >= NOTE_WORDS ? 'checkpoint' : null;
  // Phase 9: what to remember, read from the words as said; no word limit, before another day.
  const memory = memorySaid(text);
  if (memory?.alone) return 'memory_alone';
  if (memory?.text) return 'memory_add';
  if (words <= LONG && (FIND.test(sentence) || FIND_DECIDED.test(sentence))) return 'memory_find';
  if (WORKED_ON.test(sentence)) return 'worked_on';
  if (NUDGE_LATER.test(sentence)) return 'nudge_later';
  if (words <= WAIT_WORDS && waitWords(sentence)) return 'wait_on';
  // "That's done" is the focus form's while a session is open (resolveIntent).
  const task = DONE_SAID.test(sentence) ? null : taskSaid(sentence);
  if (task && (task.intent !== 'task_defer' || dayOf(task.day, 0) !== null)) return task.intent;
  if (WEEK.test(sentence)) return 'brief_week';
  if (OTHER_DAY.test(sentence)) return null;
  const found = [...PROJECT_PATTERNS, ...PATTERNS].find(([, pattern, max = MAX_WORDS]) => words <= max && pattern.test(sentence))?.[0];
  // Phase 10: a chore said done is tried last, only where the sentence would be a thought.
  return found ?? (upkeepSaid(sentence) ? 'upkeep_done' : null);
}

/** The shortest and longest stretch a sentence may ask about, in minutes. */
const SHORTEST = 15;
const LONGEST = 720;

/**
 * The length a sentence asks for, in minutes, on the 15-minute grid (rounded up, 15 to 720; "another
 * hour" and anything without a length: an hour), whether it is "another" (after what is happening
 * now), and which limit was applied when the length said was outside them.
 * → { minutes, another, limited: null | 'shortest' | 'longest' }
 */
export function lengthOf(text) {
  const sentence = normalizeUtterance(text);
  const m = sentence.match(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half an|an?) (minutes?|mins?|hours?|hrs?)/);
  let raw = 60;
  if (m) {
    const n = m[1] === 'half an' ? 0.5 : m[1] === 'a' || m[1] === 'an' ? 1 : /^\d+$/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS.indexOf(m[1]) + 1;
    raw = m[2].startsWith('h') ? n * 60 : n;
  }
  const limited = raw > LONGEST ? 'longest' : raw < SHORTEST ? 'shortest' : null;
  return { minutes: Math.min(LONGEST, Math.max(SHORTEST, Math.ceil(raw / 15) * 15)), another: /\banother\b/.test(sentence), limited };
}

const nextMidnight = (ts) => { const d = new Date(ts); d.setHours(24, 0, 0, 0); return d.getTime(); };

/** Planned blocks and events that overlap [from, to), timed ones by start, all-day ones apart. */
function entries(db, from, to) {
  const blocks = db.prepare(`SELECT t.id, t.title, b.start_ts, b.end_ts, 0 AS all_day, 'task' AS type FROM schedule_blocks b
    JOIN tasks t ON t.id = b.task_id WHERE b.end_ts > ? AND b.start_ts < ?`).all(from, to);
  const events = db.prepare(`SELECT id, title, start_ts, end_ts, all_day, 'event' AS type FROM events
    WHERE end_ts > ? AND start_ts < ?`).all(from, to);
  const all = [...blocks, ...events]
    .map((e) => ({ type: e.type, id: e.id, title: e.title.slice(0, MAX_TITLE), start_ts: e.start_ts, end_ts: e.end_ts, allDay: Boolean(e.all_day) }))
    .sort((a, b) => a.start_ts - b.start_ts || a.end_ts - b.end_ts);
  return { timed: all.filter((e) => !e.allDay), allDay: all.filter((e) => e.allDay) };
}

const item = ({ type, id, title, start_ts, end_ts }) => ({ type, id, title, start_ts, end_ts });
const rightNow = (running, now) => `Right now: ${list(running.map((e) => `${e.title}, until ${untilTime(e.end_ts, now)}`))}.`;

function planToday(db, now) {
  const { timed, allDay } = entries(db, now, nextMidnight(now));
  const running = timed.filter((e) => e.start_ts <= now);
  const later = timed.filter((e) => e.start_ts > now);
  const sentences = [];
  if (running.length) sentences.push(rightNow(running, now));
  if (later.length) {
    const named = later.slice(0, NAMED_LATER).map((e) => `${e.title} ${atTime(e.start_ts, now)}`);
    const more = later.length - NAMED_LATER;
    sentences.push(`Later today: ${more > 0 ? `${named.join(', ')} and ${more} more` : list(named)}.`);
  } else {
    sentences.push(running.length ? 'Nothing after that today.' : 'Nothing else is planned for today.');
  }
  if (allDay.length) {
    const named = allDay.slice(0, NAMED_ALL_DAY).map((e) => e.title);
    const more = allDay.length - NAMED_ALL_DAY;
    sentences.push(`All day: ${more > 0 ? `${named.join(', ')} and ${more} more` : list(named)}.`);
  }
  const waiting = db.prepare("SELECT COUNT(*) AS n FROM captures WHERE kind = 'capture' AND status != 'processed'").get().n;
  if (waiting) sentences.push(waiting === 1 ? '1 thing you said is still waiting to be sorted.' : `${waiting} things you said are still waiting to be sorted.`);
  return { spoken: sentences.join(' '), items: [...running, ...later, ...allDay].map(item) };
}

function whatsNext(db, now) {
  const { timed } = entries(db, now, now + NEXT_WINDOW_DAYS * DAY);
  const current = timed.find((e) => e.start_ts <= now);
  const next = timed.find((e) => e.start_ts > now);
  const sentences = [];
  if (current) sentences.push(rightNow([current], now));
  if (next) sentences.push(`Next is ${next.title} ${atTime(next.start_ts, now)}.`);
  else sentences.push(current ? 'Nothing is planned after that.' : `Nothing is planned for the next ${NEXT_WINDOW_DAYS} days.`);
  return { spoken: sentences.join(' '), items: [current, next].filter(Boolean).map(item) };
}

// ---------- the questions of P5: every sentence is built from the fields of what it returns ----------

/** What ends free time, said after "until …, when": the boundary named. */
function boundaryWords(b) {
  if (!b) return '';
  if (b.kind === 'event') return b.leave ? `, when you need to leave for ${q(b.title)}` : `, when ${q(b.title)} starts`;
  if (b.kind === 'pin') return `, when ${q(b.title)} is pinned`;
  if (b.kind === 'obligation') return `, when ${q(b.title)} should be started`;
  if (b.kind === 'planned') return `, when ${q(b.title)} is planned`;
  if (b.kind === 'work_hours') return ', when work starts';
  return ', when it is bedtime';
}

/** "Start ‘Write report’ now. …", from the next action. */
function actionWords(n, now) {
  const until = n.until === null ? null : untilTime(n.until, now);
  if (n.kind === 'event') return `You are in ${q(n.title)} until ${until}.`;
  if (n.kind === 'prepare') {
    const leave = n.reason.find((r) => r.term === 'leave_by');
    return n.title === null ? `Time to leave: your way starts by ${untilTime(leave.at, now)}.` : `Time to get ready for ${q(n.title)}: leave by ${untilTime(leave.at, now)}.`;
  }
  if (n.kind === 'rest') return n.reason[0].term === 'sleep' ? `It is time to sleep. Nothing is planned until ${until}.` : `Take a break until ${until}.`;
  if (n.kind === 'task') {
    const others = n.alternatives.map((a) => q(a.title));
    // A block of the plan that began before now is kept going, not started again.
    const going = n.reason[0].term === 'planned_now' && n.reason[0].start_ts < now;
    return [going ? `Keep going on ${q(n.title)}.` : `Start ${q(n.title)} now.`, ...reasonWords(n.reason, now), ...(others.length ? [`Instead, you could do ${list(others)}.`] : [])].join(' ');
  }
  if (n.kind === 'idle' && n.reason[0].term === 'work_hours') {
    const coming = n.reason.find((r) => r.term === 'planned_next');
    return coming ? `These are working hours. Nothing is planned until ${q(coming.title)} ${atTime(coming.start_ts, now)}.` : `These are working hours until ${until}, and no work is planned.`;
  }
  if (n.kind === 'idle') return `Something is due, but nothing fits before ${until}.`;
  return until === null ? 'Nothing needs you for the rest of the day.' : `Nothing needs you until ${until}.`;
}

/** "This is an estimate: …", or nothing when the answer is confirmed. */
function estimateWords({ status, unknowns }) {
  if (status !== 'estimated') return '';
  const part = (u) => {
    if (u.type === 'captures_pending') return u.count === 1 ? '1 thing you said is not sorted yet' : `${u.count} things you said are not sorted yet`;
    if (u.type === 'inbox_open') return u.count === 1 ? '1 item in the inbox is open' : `${u.count} items in the inbox are open`;
    if (u.type === 'calendar_failed') return `the ${list(u.sources)} calendar${u.sources.length > 1 ? 's' : ''} could not be read`;
    return 'the plan could not be brought up to date';
  };
  return ` This is an estimate: ${list(unknowns.map(part))}.`;
}

const recordItem = (x, now, until) => ({ type: x.event_id ? 'event' : 'task', id: x.event_id ?? x.task_id, title: x.title, start_ts: now, end_ts: until });

function nextActionAnswer(today, now) {
  const n = today.next_action;
  const items = [n, ...(n.alternatives ?? [])].filter((x) => x.task_id || x.event_id).map((x) => recordItem(x, now, x.until));
  return { spoken: actionWords(n, now) + estimateWords(today), topic: 'next_action', items, data: { next_action: n, freedom: today.freedom } };
}

function freedomAnswer(today, now) {
  const f = today.freedom;
  let spoken;
  if (today.current?.kind === 'task') {
    spoken = `You can keep going on ${q(today.current.title)} until ${untilTime(today.current.end_ts, now)}.`;
  } else if (f.free) {
    // Free past the end of today (no bedtime: day shape off) is the rest of today.
    const today = f.until !== null && (f.because?.kind === 'sleep' || midnight(f.until) === midnight(now));
    spoken = today ? `Yes. Nothing has to happen until ${untilTime(f.until, now)}${boundaryWords(f.because)}.` : 'Yes. Nothing has to happen for the rest of today.';
  } else {
    const b = f.because;
    const end = b.at === null || b.at === undefined ? '' : ` until ${untilTime(b.at, now)}`;
    if (b.kind === 'event') spoken = `No: you are in ${q(b.title)}${end}.`;
    else if (b.kind === 'travel') spoken = `No: you are on the way${end}.`;
    else if (b.kind === 'sleep') spoken = `No: it is the night${end}.`;
    else if (b.kind === 'work_hours') spoken = `No: these are working hours${end}.`;
    else if (b.kind === 'block') spoken = `No: ${q(b.title)} is planned now${end}.`;
    else spoken = `No: ${q(b.title)} should be started ${b.at <= now ? 'now' : `by ${untilTime(b.at, now)}`}.`;
  }
  const caution = f.caution.map((c) => `${q(c.title)} is ${c.short_minutes} minutes short for ${untilTime(c.deadline_ts, now)}`);
  if (caution.length) spoken += ` But ${list(caution)}.`;
  return { spoken: spoken + estimateWords(today), topic: 'freedom', items: [], data: { freedom: f, next_transition: today.next_transition, current: today.current } };
}

/** The answer of a check, said: the verdict, what moves or slips, what would fit; never "changed". */
function checkWords(c, now, what, tonight = false) {
  const unchanged = 'I have not changed anything.';
  // A soft date is later than meant; a hard one is missed.
  const slip = (x) => (x.deadline_kind === 'soft' ? `${q(x.title)} would be later than you meant, by ${x.short_minutes} minutes` : `${q(x.title)} would miss ${untilTime(x.deadline_ts, now)}`);
  if (c.verdict === 'no') {
    const [first] = c.late;
    // `exact`: every longer stretch up to the one asked was tried: "at most".
    const fit = c.largest ? ` ${capital(`${c.largest.exact ? 'at most ' : ''}${minutesWords(c.largest.minutes)}`)} would fit.` : '';
    return `No. ${q(first.title)} would miss ${untilTime(first.deadline_ts, now)} by ${first.short_minutes} minutes.${fit} ${unchanged}`;
  }
  const moves = c.moved.slice(0, 2).map((m) => (m.to_ts === null ? `${q(m.title)} would find no room` : `${q(m.title)} moves to ${untilTime(m.to_ts, now)}`));
  if (c.verdict === 'yes_but') {
    const slips = [...c.late.slice(0, 2).map(slip), ...(c.unplanned_minutes && !c.late.length ? [`${c.unplanned_minutes} minutes of planned work would find no room`] : [])];
    return `Yes, but ${list(slips.length ? slips : moves)}. ${unchanged}`;
  }
  // Tonight is one sentence: the answer and what moves.
  if (tonight) return `Yes, you can take the evening off${moves.length ? `: ${list(moves)}` : ', and nothing moves'}. ${unchanged}`;
  return `Yes, ${what} fits. ${moves.length ? `${capital(list(moves))}.` : 'Nothing moves.'} ${unchanged}`;
}

const checkItems = (c) => c.moved.map((m) => ({ type: 'task', id: m.task_id, title: m.title, start_ts: m.to_ts, end_ts: null }));

function timeForAnswer(text, deps) {
  const { minutes, another, limited } = lengthOf(text);
  const c = deps.check(deps.now, another ? { span: 'after_current', minutes } : { minutes });
  // A length outside what is checked is said with the limit used, before the answer.
  const limit = limited ? `The ${limited} I can check is ${minutesWords(minutes)}. ` : '';
  return { spoken: limit + checkWords(c, deps.now, minutesWords(minutes)) + estimateWords(c), topic: 'time_for', items: checkItems(c), data: c };
}

function eveningAnswer(deps) {
  let c;
  try {
    c = deps.check(deps.now, { span: 'tonight' });
  } catch (e) {
    if (e.fields?.span === 'over') return { spoken: 'The evening is already over.', topic: 'evening_off', items: [], data: null };
    if (e.fields?.span === 'none') return { spoken: NO_EVENING, topic: 'evening_off', items: [], data: null };
    throw e;
  }
  return { spoken: checkWords(c, deps.now, 'the evening off', true) + estimateWords(c), topic: 'evening_off', items: checkItems(c), data: c };
}

/**
 * The open tasks with a date, the first three said; asked what is overdue (or past due), only those
 * whose date has passed, said as "was due" (never "overdue": no penalty wording).
 */
function obligationsAnswer(read, now, text) {
  const passed = /\b(?:overdue|past)\b/.test(normalizeUtterance(text));
  const all = passed ? read.obligations.filter((o) => o.deadline_ts <= now) : read.obligations;
  const none = passed ? 'Nothing is past its date.' : 'Nothing with a date is open.';
  if (!all.length) return { spoken: `${none}${estimateWords(read)}`, topic: 'obligations', items: [], data: { obligations: [] } };
  const first = all.slice(0, NAMED_LATER);
  const said = first.map((o) => {
    const soft = o.deadline_kind === 'soft';
    const due = `${q(o.title)} ${o.deadline_ts <= now ? (soft ? 'was meant to be done' : 'was due') : (soft ? 'is meant to be done' : 'is due')} ${atTime(o.deadline_ts, now)}`;
    // A soft date that slips is later than meant; only a hard one is behind or short.
    if (soft && (o.state === 'behind' || o.state === 'at_risk')) return `${due}: it will be later than you meant, by ${o.short_minutes} minutes.`;
    if (o.state === 'behind') return `${due}: it is ${o.short_minutes} minutes behind.`;
    if (o.state === 'at_risk') return `${due}: the plan is ${o.short_minutes} minutes short.`;
    if (o.recommended_start === null) return `${due}.`;
    // A start the planner has not checked (`estimated`) is said as "about".
    return `${due}: start by ${o.estimated ? 'about ' : ''}${untilTime(o.recommended_start, now)}.`;
  });
  const more = all.length - first.length;
  const items = first.map((o) => ({ type: 'task', id: o.id, title: o.title, start_ts: o.recommended_start, end_ts: o.deadline_ts }));
  return { spoken: `${said.join(' ')}${more ? ` … and ${more} more.` : ''}${estimateWords(read)}`, topic: 'obligations', items, data: { obligations: first } };
}

function whyAnswer(why, now) {
  const s = why.subject;
  const words = s.kind === 'task'
    ? [`I recommended ${q(s.title)}.`, ...reasonWords(why.reasons, now)]
    : [`I recommended ${s.kind === 'event' ? `staying in ${q(s.title)}` : s.kind === 'prepare' ? (s.title === null ? 'getting ready to leave' : `getting ready for ${q(s.title)}`) : s.kind === 'rest' ? 'a rest' : s.kind === 'idle' ? 'nothing in particular' : 'free time'}, because of what is planned now.`];
  const items = s.task_id || s.event_id ? [{ type: s.event_id ? 'event' : 'task', id: s.event_id ?? s.task_id, title: s.title, start_ts: null, end_ts: null }] : [];
  return { spoken: words.join(' ') + estimateWords(why), topic: 'why', items, data: why };
}

// ---------- the commands of P6: each one act; the answer names what that act did ----------

/** "Undo that" reaches the newest act said within this long, and nothing older. */
export const SAID_UNDO_MS = 15 * 60 * 1000;
const GO_BACK = 'Say ‘undo that’ to go back.';
/** A day whose hours end with its work (or that has none): there is no evening to take. */
const NO_EVENING = 'Your hours today have no evening after work.';
const UNCHANGED = 'Nothing was changed.';
/** Why a record of time worked (a line's why_not 'fact') is not taken back. */
export const FACT = 'That is a record of time worked, so it stays.';
const taskItem = (id, title, start, end) => ({ type: 'task', id, title, start_ts: start, end_ts: end });
const named = (xs, n = xs.length) => `${q(xs[0].title)}${n > 1 ? ` and ${n - 1} more` : ''}`;
/** "tomorrow", "Friday", "later days": where things moved to, when they all went to one day. */
function laterWords(xs, now) {
  const days = new Set(xs.map((x) => dayWords(x.to_ts, now).replace(/^on /, '')));
  return days.size === 1 ? [...days][0] : 'later days';
}

function resetAnswer(db, deps) {
  const { now } = deps;
  const { schedule, ...data } = deps.reset(now);
  if (!data.changed) return { spoken: "Today's plan already fits from now. Nothing moved.", topic: 'day_reset', action: 'none', items: [], data };
  const sentences = [`I planned the rest of today again from ${sayTime(now)}.`];
  const items = [];
  const next = schedule.blocks.filter((b) => b.end_ts > now).sort((a, b) => a.start_ts - b.start_ts)[0];
  if (next) {
    const title = data.moved.find((m) => m.task_id === next.task_id)?.title ?? db.prepare('SELECT title FROM tasks WHERE id = ?').get(next.task_id).title;
    sentences.push(`Next: ${q(title)} ${next.start_ts <= now ? `until ${untilTime(next.end_ts, now)}` : atTime(next.start_ts, now)}.`);
    items.push(taskItem(next.task_id, title, next.start_ts, next.end_ts));
  }
  const later = data.moved.filter((m) => m.later_day);
  if (later.length) sentences.push(`${named(later)} moved to ${laterWords(later, now)}.`);
  const lost = data.moved.filter((m) => m.to_ts === null);
  if (lost.length) sentences.push(`${named(lost)} found no room.`);
  for (const m of [...later, ...lost]) items.push(taskItem(m.task_id, m.title, m.to_ts, null));
  for (const s of data.short) {
    sentences.push(`${q(s.title)} is ${s.short_minutes} minutes short for ${untilTime(s.deadline_ts, now)}.`);
    items.push(taskItem(s.task_id, s.title, null, s.deadline_ts));
  }
  // Said only when something moved: there is then something to go back to.
  if (data.moved_count) sentences.push(GO_BACK);
  return { spoken: sentences.join(' '), topic: 'day_reset', action: 'updated', items, data };
}

/** Phase 10: a break said with no length: the profile's break (recovery.minutes). */
const BREAK = /^(?:i need a break|(?:im|i am) not ready(?: to start)?(?: yet)?)$/;

function timeOffAnswer(db, text, deps) {
  const { now } = deps;
  const tonight = /\b(?:evening|night|tonight)\b/.test(normalizeUtterance(text));
  const { minutes, limited } = BREAK.test(normalizeUtterance(text)) ? { minutes: profileValues(db).recovery.minutes, limited: null } : lengthOf(text);
  const none = (spoken, data = null) => ({ spoken, topic: 'time_off', action: 'none', items: [], data });
  let answer;
  try {
    answer = deps.take(now, tonight ? { span: 'tonight' } : { minutes });
  } catch (e) {
    if (e.fields?.span === 'over') return none(`The evening is already over. ${UNCHANGED}`);
    if (e.fields?.span === 'none') return none(`${NO_EVENING} ${UNCHANGED}`);
    throw e;
  }
  const limit = !tonight && limited ? `The ${limited} I can take is ${minutesWords(minutes)}. ` : '';
  const { schedule, ...data } = answer.body;
  if (data.already) return none(`${limit}${tonight ? 'Tonight' : 'That time'} is already yours, until ${untilTime(data.event.end_ts, now)}. ${UNCHANGED}`, data);
  if (data.code === 'not_feasible') {
    const [first] = data.late;
    const fit = data.largest ? ` ${capital(`${data.largest.exact ? 'at most ' : ''}${minutesWords(data.largest.minutes)}`)} would fit.` : '';
    return none(`${limit}I have not changed anything. ${q(first.title)} would miss ${untilTime(first.deadline_ts, now)} by ${first.short_minutes} minutes.${fit}`, data);
  }
  const { event } = data;
  const whose = tonight ? 'Tonight is yours' : minutes === 60 ? 'The next hour is yours' : `The next ${minutesWords(minutes)} are yours`;
  const sentences = [`${limit}${whose} until ${untilTime(event.end_ts, now)}.`];
  const items = [{ type: 'event', id: event.id, title: event.title, start_ts: event.start_ts, end_ts: event.end_ts }];
  const slips = data.late.slice(0, 2);
  for (const x of slips) {
    sentences.push(`${q(x.title)} will ${x.deadline_kind === 'soft' ? `be later than you meant, by ${x.short_minutes} minutes` : `miss ${untilTime(x.deadline_ts, now)} by ${x.short_minutes} minutes`}.`);
    items.push(taskItem(x.task_id, x.title, null, x.deadline_ts));
  }
  if (data.unplanned_minutes && !data.late.length) sentences.push(`${data.unplanned_minutes} minutes of planned work found no room.`);
  const moves = data.moved.slice(0, 2);
  if (!moves.length) sentences.push('Nothing moved.');
  else {
    const more = data.moved_count - moves.length;
    const words = moves.map((m) => (m.to_ts === null ? `${q(m.title)} found no room` : `${q(m.title)} moved to ${untilTime(m.to_ts, now)}`));
    sentences.push(`${capital(more > 0 ? `${words.join(', ')} and ${more} more` : list(words))}.`);
    for (const m of moves) items.push(taskItem(m.task_id, m.title, m.to_ts, null));
    sentences.push(GO_BACK);
  }
  return { spoken: sentences.join(' '), topic: 'time_off', action: 'created', items, data };
}

/** The sources of a sentence spoken aloud (docs/API.md §2): what "undo that" can reach. Typed words are not. */
export const SPOKEN_SOURCES = ['voice', 'home_assistant', 'assist_fallback'];

/**
 * The last thing said: the act of the newest sentence spoken aloud (SPOKEN_SOURCES) within
 * SAID_UNDO_MS, by when the sentence was said (not when its act was written: a thought is sorted
 * later), never an undo itself; when it cannot be taken back, nothing older is reached.
 */
function undoAnswer(db, deps) {
  const { now } = deps;
  const none = (spoken, data = null) => ({ spoken, topic: 'undo', action: 'none', items: [], data });
  // When it was said: a command acts in the request that says it (said again, it acts again then);
  // a thought is sorted later, so its sentence's own time.
  const line = db.prepare(`SELECT j.id, j.summary, j.undone_at, j.why_not, CASE WHEN c.kind = 'command' THEN j.ts ELSE c.created_at END AS said
    FROM journal j JOIN captures c ON c.id = j.capture_id
    WHERE j.kind = 'action' AND j.undo_of IS NULL AND c.source IN (${SPOKEN_SOURCES.map(() => '?').join(', ')}) AND said >= ?
    ORDER BY said DESC, j.ts DESC, j.rowid DESC LIMIT 1`).get(...SPOKEN_SOURCES, now - SAID_UNDO_MS);
  if (!line) return none(`Nothing you said in the last 15 minutes can be taken back. ${UNCHANGED}`);
  if (line.undone_at !== null) return none(`That was already taken back. ${UNCHANGED}`, { journal_id: line.id });
  if (line.why_not === 'fact') return none(`${FACT} ${UNCHANGED}`, { journal_id: line.id, code: 'not_undoable' });
  let done;
  try {
    done = deps.undo(line.id, now);
  } catch (e) {
    if (!(e instanceof UndoError)) throw e;
    const why = e.code === 'moved_on' ? describeBlocked(e.blocked) : 'it cannot be taken back.';
    return none(`I could not take that back: ${why} ${UNCHANGED}`, { journal_id: line.id, code: e.code, ...(e.blocked ? { blocked: e.blocked } : {}) });
  }
  const { schedule, ...data } = done;
  return { spoken: [`Took back: ${done.undone.summary}.`, ...done.notes].join(' '), topic: 'undo', action: 'updated', items: [], data };
}

/**
 * Phase 9: what is said when a name fits several records whole (naming.js decide): two or three are
 * asked about (`ask`: the options; nothing is written), four or more are told to say the whole name.
 * `what`: 'task' or 'project'. Called only with two or more.
 */
function askOrMany(db, intent, records, what) {
  const out = decide(records);
  const none = (spoken, data) => ({ spoken, topic: intent, action: 'none', items: [], data });
  if (out.many) return none(manyCalled(out.many, what), { many: out.many });
  // Options of one title are told apart by a detail, said and sent (review M3; an older client ignores it).
  const rows = out.ask.map((r) => (what === 'task'
    ? db.prepare('SELECT t.title, p.name AS project, t.deadline_ts AS due, t.created_at AS added FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?').get(r.id)
    : db.prepare('SELECT name AS title, status, created_at AS added FROM projects WHERE id = ?').get(r.id)));
  const details = optionDetails(rows);
  const options = out.ask.map((r, i) => ({ n: i + 1, type: what, id: r.id, title: rows[i].title, ...(details[i] ? { detail: details[i] } : {}) }));
  return { ...none(whichWords(options), { asked: true }), ask: options };
}

/**
 * Whether the option chosen still fits what was asked (it may have changed since the question).
 * → the row, or null.
 */
function stillFits(db, intent, option) {
  if (option.type === 'task') {
    const task = db.prepare("SELECT * FROM tasks WHERE id = ? AND status IN ('todo', 'in_progress')").get(option.id);
    return task && (intent !== 'wait_over' || task.waiting_on != null) ? task : null;
  }
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(option.id);
  const fits = intent === 'project_pause' ? FITS.pause : intent === 'project_activate' ? FITS.activate : FITS.open;
  return project && fits(project) ? project : null;
}

/**
 * The answer to a question Flow asked (deps.pending: { intent, text, options }; deps.pick: naming.js
 * chosen's { n } or { cancel }): the asked intent run with the chosen record, as one act of this
 * sentence; "never mind" changes nothing; an option gone or no longer fitting changes nothing.
 */
function choiceAnswer(db, deps) {
  const { pending, pick } = deps;
  const none = (spoken, data) => ({ spoken, results: [{ type: 'answer', action: 'none', topic: pending.intent, items: [], data }] });
  if (pick.cancel) return none(CANCELLED, { cancelled: true });
  const option = pending.options.find((o) => o.n === pick.n);
  const row = stillFits(db, pending.intent, option);
  if (!row) return none(GONE, { gone: { type: option.type, id: option.id } });
  const target = { ...pending.keep, ...(option.type === 'task' ? { taskId: row.id } : { projectId: row.id }) };
  return runIntent(db, pending.intent, { ...deps, text: pending.text, target });
}

const NOTHING_RUNNING = 'Nothing is running, so I changed nothing.';
const ranFor = (minutes) => (minutes >= 60 ? `${Math.floor(minutes / 60)} hour${minutes >= 120 ? 's' : ''}${minutes % 60 ? ` ${minutes % 60} minutes` : ''}` : `${minutes} minutes`);
const FOCUS_VERBS = { focus_done: 'complete', focus_stop: 'stop', focus_pause: 'pause', focus_interrupt: 'interrupt', focus_resume: 'resume' };

/** A focus session by voice: deps.focus(now, verb, options) (focus-sessions.js, bound to the sentence). */
function focusAnswer(db, intent, text, deps) {
  const { now } = deps;
  const none = (spoken, data = null) => ({ spoken, topic: intent, action: 'none', items: [], data });
  // A break said while the session is paused: it is paused, nothing more (review L4).
  const paused = intent === 'focus_pause' && BREAK.test(normalizeUtterance(text))
    ? db.prepare("SELECT f.paused_at, t.title FROM focus_sessions f JOIN tasks t ON t.id = f.task_id WHERE f.open = 1 AND f.state = 'paused'").get() : null;
  if (paused) return none(`${q(paused.title)} is paused since ${sayTime(paused.paused_at)}. ${UNCHANGED}`);
  let out;
  try {
    if (intent === 'focus_start') {
      const sentence = normalizeUtterance(text);
      const name = nameOf(sentence);
      const named = name === null || deps.target ? [] : startFits(db, name, sentence);
      if (named.length > 1) return askOrMany(db, intent, named, 'task');
      out = deps.focus(now, 'start', deps.target ? { taskId: deps.target.taskId } : name === null ? {} : { taskId: named[0].id });
    } else if (intent === 'focus_extend') out = deps.focus(now, 'extend', { minutes: lengthOf(text).minutes });
    else out = deps.focus(now, FOCUS_VERBS[intent], {});
  } catch (e) {
    if (e.code === 'no_session') return none(NOTHING_RUNNING);
    if (e.code === 'nothing_to_start') return none(`Nothing is ready to start right now. ${UNCHANGED}`);
    if (e.code === 'invalid' && intent === 'focus_extend') return none(`I can add 15 minutes to 4 hours, in quarter hours. ${UNCHANGED}`, { code: e.code });
    if (e.code === 'invalid_transition' || e.code === 'not_current' || e.code === 'task_closed') return none(`I could not do that: ${e.message.charAt(0).toLowerCase()}${e.message.slice(1)}. ${UNCHANGED}`, { code: e.code });
    throw e;
  }
  const { schedule: _s, ...data } = out;
  const s = out.session ?? out.ended;
  const items = s ? [taskItem(s.task_id, s.title, s.started_at, s.until)] : [];
  const title = s ? q(s.title) : '';
  if (intent === 'focus_start') {
    if (out.already_running) return none(`${title} is already running, until ${untilTime(s.until, now)}.`, data);
    // Another session was running: it was stopped first, and that is said first.
    const sentences = [...(out.ended ? [`Stopped ${q(out.ended.title)} after ${ranFor(out.ended.active_minutes)}.`] : []), `Started ${title} until ${untilTime(s.until, now)}.`];
    for (const x of out.consequences.short) sentences.push(`${q(x.title)} is now short for ${untilTime(x.deadline_ts, now)}.`);
    if (out.overlaps.length) sentences.push(`${q(out.overlaps[0].title)} starts at ${untilTime(out.overlaps[0].start_ts, now)}.`);
    return { spoken: sentences.join(' '), topic: intent, action: 'created', items, data };
  }
  if (intent === 'focus_extend') {
    if (!out.ok) {
      const why = out.stop ? `${out.stop.title ? q(out.stop.title) : 'Something fixed'} is at ${untilTime(out.stop.at, now)}.` : out.late[0] ? `${q(out.late[0].title)} would miss ${untilTime(out.late[0].deadline_ts, now)} by ${out.late[0].short_minutes} minutes.` : '';
      const fit = out.largest ? ` ${capital(minutesWords(out.largest.minutes))} would fit.` : '';
      return none(`I have not changed anything. ${why}${fit}`, data);
    }
    const moved = out.moved.length ? `${q(out.moved[0].title)} moved.` : 'Nothing moved.';
    return { spoken: `Done. You have until ${untilTime(s.until, now)}. ${moved}`, topic: intent, action: 'updated', items, data };
  }
  const task = out.task;
  const left = Math.max(0, task.duration_minutes - (task.done_minutes ?? 0));
  const spoken = {
    focus_done: () => `Marked ${title} done after ${ranFor(s.active_minutes)}. Say ‘undo that’ if it isn't finished.`,
    focus_stop: () => `Stopped ${title} after ${ranFor(s.active_minutes)}; ${left} minutes are left.`,
    focus_pause: () => `Paused ${title} at ${sayTime(now)}.`,
    focus_interrupt: () => `Noted: ${title} is interrupted at ${sayTime(now)}, and its time is free again.`,
    focus_resume: () => `Back to ${title} until ${untilTime(s.until, now)}.`,
  }[intent]();
  return { spoken, topic: intent, action: 'updated', items, data };
}

// ---------- Phase 9 Task 5: "that", and three changes by voice ----------

/**
 * Not before a day, under a project, or done, by voice: the task the sentence names whole, the subject
 * (a reference), or the option chosen (deps.target). Each sets one thing, through deps.changeTask(now,
 * task, body) (tasks-store.js changeTask, bound to the sentence; it plans again).
 */
function taskAnswer(db, intent, text, deps) {
  const { now } = deps;
  const none = (spoken, data = null) => ({ spoken, topic: intent, action: 'none', items: [], data });
  const read = taskSaid(normalizeUtterance(text));
  // A filing is read at the split that names a task and a project (fileTarget). An answer to its
  // second question (the project) carries the task and the project chosen, not the words.
  const said = intent === 'task_file' && !deps.target?.projectId ? { ...read, ...fileTarget(db, read) } : read;
  let task;
  if (deps.target?.taskId) task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(deps.target.taskId);
  else if (said.ref) {
    const subject = subjectOf(db, now);
    if (!subject) return none(NO_SUBJECT, { code: 'no_subject' });
    if (subject.type === 'event') return none(EVENT_SUBJECT, { code: 'event' });
    task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(subject.id);
  } else {
    const whole = tasksNamed(db, said.name, true);
    if (whole.length > 1) return askOrMany(db, intent, whole, 'task');
    task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(whole[0].id);
  }
  const items = [taskItem(task.id, task.title, null, null)];
  let body;
  let edit;
  if (intent === 'task_defer') {
    const start = dayOf(said.day, now);
    // A date is not passed (AS7): a start after the day of the task's own date is refused, while that
    // date is still to come. A task whose date has passed may be put off (review M8, Decision 4).
    if (start.ts !== null && task.deadline_ts != null && task.deadline_ts > now && start.ts > midnight(task.deadline_ts)) return { ...none(pastDateWords(task.title, task.deadline_ts, now), { code: 'past_date', task_id: task.id }), items };
    body = { earliest_start_ts: start.ts };
    edit = { verb: 'task.defer', summary: deferSummary(task.title, start.ts) };
  } else if (intent === 'task_file') {
    const called = deps.target?.projectId ? [{ id: deps.target.projectId }] : projectsCalled(db, said.project);
    if (called.length > 1) return { ...askOrMany(db, intent, called, 'project'), keep: { taskId: task.id } };
    body = { project_id: called[0].id };
    edit = { verb: 'task.file', summary: fileSummary(task.title, db.prepare('SELECT name FROM projects WHERE id = ?').get(called[0].id).name) };
  } else body = { status: 'done' };
  const out = deps.changeTask(now, task, body, edit);
  const data = { task_id: task.id, journal: out.journal };
  if (!out.journal) return { ...none(`${capital(sameWords(intent, task, now))} ${UNCHANGED}`, data), items };
  const after = withNotPlanned(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id));
  // What the plan now says of it: an issue that names it, or that it is not planned.
  const issue = readPlan(db).issues.find((i) => i.task_id === task.id)?.kind ?? null;
  const spoken = intent === 'task_defer' ? deferWords(after, now, issue)
    // Only a project that is not active is said here; a task not planned for a reason of its own (it
    // starts after the plan's days, it waits) is said as filed, as it is.
    : intent === 'task_file' ? fileWords(after, db.prepare('SELECT name FROM projects WHERE id = ?').get(after.project_id).name, notPlannedSaid(after.not_planned?.project ? [{ title: after.title, not_planned: after.not_planned }] : []))
      : doneWords(after);
  return { spoken, topic: intent, action: 'updated', items, data };
}
/** A change that changed nothing (it was so already). */
const sameWords = (intent, task, now) => ({ task_defer: sameStartWords(task, now), task_file: `${q(task.title)} is already there.`, task_done: `${q(task.title)} is already done.` }[intent]);

// ---------- 8a: projects and notes by voice ----------

const projectRows = (db) => db.prepare('SELECT * FROM projects ORDER BY created_at, rowid').all();
/** What a project's state must be for what is asked of it by name (review: duplicate names). */
const OPEN_STATES = new Set(['active', 'paused', 'idea']);
const FITS = {
  pause: (p) => p.status === 'active',
  activate: (p) => p.status !== 'active',
  open: (p) => OPEN_STATES.has(p.status),
};
/**
 * The project a name said means (portfolio.js matchProject over the names as words), preferring one
 * whose state `fits` the verb. → { project } | { none } | { many: [names] }
 */
function projectNamed(db, spoken, fits = FITS.open, whole = false) {
  const rows = projectRows(db).filter((p) => !whole || nameFit(plainWords(p.name), plainWords(spoken)) === 'whole');
  const found = matchProject(rows.map((p) => ({ id: p.id, name: plainWords(p.name), status: p.status })), plainWords(spoken), fits);
  if (found.project) return { project: rows.find((p) => p.id === found.project.id) };
  if (found.many) {
    // Phase 9: of several, those the name fits whole decide (naming.js): one is the project, two or
    // more are asked about; none is said as before.
    const whole = found.ids.map((id) => rows.find((p) => p.id === id)).filter((p) => nameFit(plainWords(p.name), plainWords(spoken)) === 'whole');
    if (whole.length === 1) return { project: whole[0] };
    if (whole.length) return { ask: whole };
    return { many: found.ids.map((id) => rows.find((p) => p.id === id).name) };
  }
  return found;
}
/** The command of a note said, read from the words as said (the stored text keeps its own punctuation). */
const NOTE_SAID = /^\s*(?:(?:hey|ok|okay|flow|please)\b[\s,.!]*)*(checkpoint|save my progress|note for next time)\b[\s:,.]*(.*)$/is;
const NAME_WORD = { checkpoint: 'for', 'save my progress': 'on' };

/**
 * Where a note said goes, and its words. With a name ("checkpoint for docker: …"): the project it
 * names, the name ending at ":" or "," or, with neither, the longest project name the words begin
 * with. With none, or a name that is no project: the open session's task, or the one stopped within
 * thirty minutes (the service decides which), the words as said. → { text, project? } | { why: 'unnamed' | 'none', text } |
 * { why: 'ask', records, text } | { why: 'many', names } | null (not a
 * note: no command, or fewer than three words). Reads only.
 */
export function checkpointSaid(db, text, now) {
  const said = String(text ?? '').match(NOTE_SAID);
  if (!said) return null;
  const command = said[1].toLowerCase().replace(/\s+/g, ' ');
  let rest = said[2].trim();
  let named = null;
  const word = NAME_WORD[command];
  const withName = word && rest.match(new RegExp(`^${word}\\s+(.*)$`, 'is'));
  if (withName) {
    const after = withName[1];
    const mark = after.search(/[:,]/);
    if (mark > 0) {
      named = after.slice(0, mark).trimEnd();
      rest = after.slice(mark + 1).trimStart();
    } else {
      const tokens = after.split(/\s+/);
      const names = new Set(projectRows(db).map((p) => plainWords(p.name)));
      let longest = 0;
      for (let i = 1; i <= tokens.length; i++) if (names.has(plainWords(tokens.slice(0, i).join(' ')))) longest = i;
      named = tokens.slice(0, Math.max(longest, 1)).join(' ');
      rest = tokens.slice(Math.max(longest, 1)).join(' ');
    }
  }
  if (plainWords(rest).split(' ').filter(Boolean).length < NOTE_WORDS) return null;
  const held = () => db.prepare('SELECT 1 FROM focus_sessions WHERE open = 1').get()
    ?? db.prepare('SELECT 1 FROM focus_sessions WHERE open IS NULL AND ended_at IS NOT NULL AND ended_at >= ? AND ended_at <= ?').get(now - RECENT_STOP_MS, now);
  if (named !== null) {
    const found = projectNamed(db, named);
    // A name that is no project ("checkpoint for tomorrow: …") with a session to note: the session's,
    // every word as said (review).
    if (found.none) return held() ? { text: said[2].trim() } : { why: 'none', text: said[2].trim() };
    if (found.ask) return { why: 'ask', records: found.ask, text: rest };
    if (found.many) return { why: 'many', names: found.many };
    return { text: rest, project: found.project };
  }
  return held() ? { text: rest } : { why: 'unnamed', text: rest };
}

/**
 * What is said when a sentence that looked like a command was kept as a thought (a wait with no task,
 * a memory too long to keep whole), or null. Phase 9: a note said is never a thought (Decision 11).
 */
export function thoughtWords(db, text) {
  if (memorySaid(text)?.tooLong) return TOO_LONG;
  const intent = matchIntent(text);
  if (intent === 'wait_on' || intent === 'wait_over') return waitThought(waitTarget(db, intent, normalizeUtterance(text)));
  return null;
}

/** A note said: added through deps.checkpoint(now, body) (projects-store.js addCheckpoint, bound to the sentence). */
function checkpointAnswer(db, text, deps) {
  const said = checkpointSaid(db, text, deps.now);
  if (said.why === 'ask' && !deps.target) return askOrMany(db, 'checkpoint', said.records, 'project');
  // Phase 9: a name no project fits whole is not guessed; a note with nowhere to go is remembered (Decision 11).
  if (said.why === 'many') return { spoken: manyCalled(said.names.length, 'project'), topic: 'checkpoint', action: 'none', items: [], data: null };
  if (said.why === 'unnamed' || said.why === 'none') {
    const { memory, journal } = deps.memoryAdd(deps.now, { text: said.text, kind: 'note', source: 'checkpoint' });
    return { spoken: NO_SESSION, topic: 'checkpoint', action: 'created', items: [], data: { journal }, result: { type: 'memory', id: memory.id, action: 'created', kind: memory.kind, data: { journal } } };
  }
  const { text: words } = said;
  const project = deps.target ? { id: deps.target.projectId } : said.project;
  const { checkpoint, journal } = deps.checkpoint(deps.now, { text: words, source: 'said', ...(project ? { project_id: project.id } : {}) });
  const name = checkpoint.project_id ? db.prepare('SELECT name FROM projects WHERE id = ?').get(checkpoint.project_id).name : db.prepare('SELECT title FROM tasks WHERE id = ?').get(checkpoint.task_id).title;
  return { spoken: keptWords({ name }), topic: 'checkpoint', action: 'created', items: [], data: { checkpoint_id: checkpoint.id, journal } };
}

/** The name in a sentence about one project, as said. */
const nameIn = (sentence, intent) => ({
  resume: () => sentence.match(/^(?:where was i|where did i leave off) (?:on|with) (.+)$|^catch me up on (.+)$/)?.slice(1).find(Boolean) ?? null,
  project_pause: () => sentence.match(/^(?:pause (?:the )?project (.+)|put (?:the )?(.+) on hold)$/).slice(1).find(Boolean),
  project_activate: () => sentence.match(/^(?:activate|resume) (?:the )?project (.+?)(?: anyway)?$/)[1],
}[intent]());

/** Pause or activate a project by voice: deps.projectState(now, id, body) (projects-store.js changeProject, bound to the sentence). */
function projectStateAnswer(db, intent, text, deps) {
  const { now } = deps;
  const sentence = normalizeUtterance(text);
  const none = (spoken) => ({ spoken, topic: intent, action: 'none', items: [], data: null });
  const found = deps.target ? { project: db.prepare('SELECT * FROM projects WHERE id = ?').get(deps.target.projectId) }
    : projectNamed(db, nameIn(sentence, intent), intent === 'project_pause' ? FITS.pause : FITS.activate, ON_HOLD.test(sentence));
  if (found.none) return none(`${NO_SUCH_PROJECT} ${UNCHANGED}`);
  if (found.ask) return askOrMany(db, intent, found.ask, 'project');
  if (found.many) return none(`${manyWords(found.many)} ${UNCHANGED}`);
  const anyway = intent === 'project_activate' && / anyway$/.test(sentence);
  let out;
  try {
    out = deps.projectState(now, found.project.id, intent === 'project_pause' ? { status: 'paused' } : { status: 'active', force: anyway });
  } catch (e) {
    if (!(e instanceof ProjectError) || e.code !== 'over_limit') throw e;
    return none(`${e.answer.said} Say ‘activate project ${found.project.name} anyway’, or pause one first.`);
  }
  const { schedule: _s, ...data } = out;
  return { spoken: stateWords(out.project, out.left, now), topic: intent, action: out.journal ? 'updated' : 'none', items: [], data };
}

/** "Where was I" (on a project): the resume, spoken. With no name, the open session's task, else the newest note of all. */
function resumeAnswer(db, now, deps) {
  const answer = (spoken, data = null) => ({ spoken, items: [], data });
  const name = nameIn(normalizeUtterance(deps.text ?? ''), 'resume');
  if (name !== null) {
    const found = deps.target ? { project: db.prepare('SELECT * FROM projects WHERE id = ?').get(deps.target.projectId) } : projectNamed(db, name);
    if (found.none) return answer(NO_SUCH_PROJECT);
    if (found.ask) return askOrMany(db, 'resume', found.ask, 'project');
    if (found.many) return answer(manyWords(found.many));
    const resume = readResume(db, now, { projectId: found.project.id }, { spoken: true });
    return resume ? answer(resume.said, { resume }) : answer(nothingNotedWords(found.project));
  }
  const open = db.prepare('SELECT f.task_id, t.title FROM focus_sessions f JOIN tasks t ON t.id = f.task_id WHERE f.open = 1').get();
  if (open) {
    const resume = readResume(db, now, { taskId: open.task_id }, { spoken: true });
    return resume ? answer(resume.said, { resume, task_id: open.task_id }) : answer(nothingNotedWords({ name: open.title }));
  }
  const newest = db.prepare('SELECT * FROM checkpoints ORDER BY created_at DESC, rowid DESC LIMIT 1').get();
  if (!newest) return answer('Nothing was noted.');
  const resume = resumeView(newest, now, { spoken: true });
  return answer(resume.said, { resume, task_id: newest.task_id });
}

// ---------- 8b: waiting by voice ----------

/** The parts of a wait said: [{ who, name }] for each way the words split, and the day to ask, or null. */
function waitWords(sentence) {
  for (const [form, pattern] of WAIT_ON.entries()) {
    const m = sentence.match(pattern);
    if (!m) continue;
    const at = form === 0 ? 2 : 3;
    const ask = askDays(m[at], m[at + 1]);
    if (ask === undefined) return null;
    const splits = form === 0 ? linkSplits(m[1]) : [{ who: m[2], name: m[1] }];
    if (!splits.length || splits.some((x) => OTHER_DAY.test(x.who) || OTHER_DAY.test(x.name))) return null;
    return { splits, ask };
  }
  return null;
}
/** Every way "<who> for|about|on <task>" splits. */
function linkSplits(rest) {
  const words = rest.split(' ');
  const out = [];
  for (let i = 1; i < words.length - 1; i++) if (['for', 'about', 'on'].includes(words[i])) out.push({ who: words.slice(0, i).join(' '), name: words.slice(i + 1).join(' ') });
  return out;
}
/** Days until the follow-up said: null for none, undefined for a number of days not allowed. */
function askDays(said, n) {
  if (said === undefined) return null;
  if (said === 'tomorrow') return 1;
  if (said === 'in a week' || said === 'next week') return 7;
  const days = /^\d+$/.test(n) ? Number(n) : NUMBER_WORDS.indexOf(n) + 1;
  return days >= 1 && days <= 366 ? days : undefined;
}
/**
 * 10 AM of the day `days` on, on the server process's local clock: the planning zone (settings
 * `timeZone`, put in process.env.TZ by db.js applyTimeZone), not the zone of the device that heard it.
 */
function askAt(now, days) {
  const d = new Date(now);
  d.setDate(d.getDate() + days);
  d.setHours(10, 0, 0, 0);
  return d.getTime();
}
/** The person as said in `text`, in its own case ("SAM Smith"), else as heard. */
function asSaid(text, who) {
  const words = who.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return String(text).match(new RegExp(words.join("[^\\p{L}\\p{N}]+"), 'iu'))?.[0] ?? who;
}
const waitRows = (db) => db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all();
/** The tasks a name said names whole, and whether it named any only in part (nameFit). */
function calledThat(rows, name) {
  const fits = rows.map((t) => [t, nameFit(plainWords(t.title), name)]);
  return { whole: fits.filter(([, f]) => f === 'whole').map(([t]) => t), part: fits.some(([, f]) => f === 'part') };
}

/**
 * The task a wait said is about (resolveIntent, thoughtWords and the command read it alike).
 * wait_on: one open task by name, or the one of them that does not wait yet; split two ways that each
 * name one, none. wait_over: the one open task of that name that waits on a person.
 * → { task, who?, ask? } | { why: 'none' | 'many' | 'two_ways', n?, title? } | null (nothing to say: a thought like any other)
 */
function waitTarget(db, intent, sentence) {
  const rows = waitRows(db);
  if (intent === 'wait_over') {
    const m = sentence.match(WAIT_OVER);
    const name = m[1] ?? m[2] ?? m[3] ?? m[4];
    const found = calledThat(rows, name).whole.filter((t) => t.waiting_on != null);
    if (found.length === 1) return { task: found[0] };
    if (found.length) return { why: 'many', n: found.length, title: found[0].title, tasks: found };
    // "No longer waiting on Sam": the one task that waits on Sam (review H1).
    const on = m[4] === undefined ? [] : rows.filter((t) => t.waiting_on != null && plainWords(t.waiting_on) === bare(name));
    return on.length === 1 ? { task: on[0] } : null;
  }
  const said = waitWords(sentence);
  const picks = [];
  let many = null;
  let part = false;
  for (const split of said.splits) {
    const { whole: found, part: some } = calledThat(rows, split.name);
    part ||= some;
    const free = found.filter((t) => t.waiting_on == null && t.after_task_id == null);
    const task = found.length === 1 ? found[0] : free.length === 1 ? free[0] : null;
    if (task) picks.push({ task, who: split.who, ask: said.ask });
    else if (found.length) many = { why: 'many', n: found.length, title: found[0].title, tasks: found, who: split.who, ask: said.ask };
  }
  if (picks.length === 1) return picks[0];
  if (picks.length) return { why: 'two_ways' };
  // A word of a title in an ordinary sentence ("the dog is waiting for a walk"): a thought, nothing said.
  return many ?? (part ? null : { why: 'none' });
}
/** What is said when a wait said is kept as a thought, or null. */
function waitThought(found) {
  // Phase 9: a name that fits several is asked about (a command), never kept as a thought.
  if (!found || found.task || found.why === 'many') return null;
  return found.why === 'none' ? NO_OPEN_TASK : TWO_WAYS;
}

/** A wait said: deps.wait(now, id, body) or deps.release(now, id) (nudge-store.js, bound to the sentence). */
function waitAnswer(db, intent, text, deps) {
  const { now } = deps;
  let found = waitTarget(db, intent, normalizeUtterance(text));
  if (found.why === 'many') {
    if (!deps.target) return askOrMany(db, intent, found.tasks, 'task');
    found = { ...found, task: { id: deps.target.taskId } };
  }
  if (intent === 'wait_over') {
    const out = deps.release(now, found.task.id);
    return { spoken: `${out.journal.summary}.`, topic: intent, action: 'updated', items: [], data: { task_id: found.task.id, journal: out.journal } };
  }
  const body = { waiting_on: asSaid(text, found.who), ...(found.ask ? { follow_up_ts: askAt(now, found.ask) } : {}) };
  const out = deps.wait(now, found.task.id, body);
  // The task it comes after is said only while it is open: one done or dropped is waited for no more (review L2).
  const after = out.task.after_task_id ? db.prepare("SELECT title FROM tasks WHERE id = ? AND status IN ('todo', 'in_progress')").get(out.task.after_task_id)?.title ?? null : null;
  const spoken = waitSaid({ title: out.task.title, on: out.task.waiting_on, after, follow_up_ts: out.task.follow_up_ts, dated: out.task.deadline_ts != null }, now);
  return { spoken, topic: intent, action: 'updated', items: [], data: { task_id: found.task.id, journal: out.journal } };
}

/** The counts of the open loops by group, every group named. */
const countsOf = (answer) => Object.fromEntries(GROUPS.map((k) => [k, answer.groups.find((g) => g.kind === k)?.count ?? 0]));

/** "What am I waiting on": the waiting group of the open loops (deps.loops), in words. */
function waitingAnswer(deps) {
  const group = deps.loops(deps.now).groups.find((g) => g.kind === 'waiting');
  const items = group?.items ?? [];
  const spoken = waitingListWords(items.map((x) => ({ title: x.title, on: x.on, after: x.after, circular: x.flags.includes('circular') })), group?.count ?? 0);
  return { spoken, topic: 'waiting_list', items: [], data: { count: group?.count ?? 0, tasks: items.map((x) => x.task_id) } };
}

/** The commands of P6, each through its service bound to the sentence: deps.reset(now), deps.take(now, query), deps.undo(id, now). */
const COMMANDS = {
  ...Object.fromEntries(['nudge_not_now', 'nudge_ack', 'nudge_let_slip', 'nudge_start', 'nudge_arrived', 'nudge_later'].map((intent) => [intent, (db, text, deps) => answerOne(db, intent, deps)])),
  quiet_on: (db, text, deps) => quietByVoice('quiet_on', /\bquiet for\b/.test(normalizeUtterance(text)) ? lengthOf(text).minutes : null, deps),
  quiet_off: (db, text, deps) => quietByVoice('quiet_off', null, deps),
  day_reset: (db, text, deps) => resetAnswer(db, deps),
  time_off: (db, text, deps) => timeOffAnswer(db, text, deps),
  // Phase 10: how the day feels (deps.energy(now), deps.setEnergy(now, level): energy-store.js, bound to the sentence).
  energy_low: (db, text, deps) => energyAnswer('low', deps),
  energy_normal: (db, text, deps) => energyAnswer('normal', deps),
  undo: (db, text, deps) => undoAnswer(db, deps),
  // 8a: a note, and a project paused or activated.
  checkpoint: (db, text, deps) => checkpointAnswer(db, text, deps),
  project_pause: (db, text, deps) => projectStateAnswer(db, 'project_pause', text, deps),
  project_activate: (db, text, deps) => projectStateAnswer(db, 'project_activate', text, deps),
  // 8b: a wait said, and ended.
  wait_on: (db, text, deps) => waitAnswer(db, 'wait_on', text, deps),
  wait_over: (db, text, deps) => waitAnswer(db, 'wait_over', text, deps),
  // Phase 9: a memory added, as said (deps.memoryAdd: memory-store.js addMemory, bound to the sentence).
  memory_add: (db, text, deps) => {
    const { kind, text: words } = memorySaid(text);
    const { memory, journal } = deps.memoryAdd(deps.now, { text: words, kind });
    return { spoken: kind === 'note' && saysANeed(words) ? NOT_A_TASK : REMEMBERED[kind], topic: 'memory_add', action: 'created', items: [], data: { journal }, result: { type: 'memory', id: memory.id, action: 'created', kind, data: { journal } } };
  },
  // Phase 9: not before a day, under a project, done.
  task_defer: (db, text, deps) => taskAnswer(db, 'task_defer', text, deps),
  task_file: (db, text, deps) => taskAnswer(db, 'task_file', text, deps),
  task_done: (db, text, deps) => taskAnswer(db, 'task_done', text, deps),
  // Phase 10: chores said done.
  upkeep_done: (db, text, deps) => choreAnswer(db, text, deps),
  ...Object.fromEntries(['focus_start', 'focus_done', 'focus_stop', 'focus_pause', 'focus_interrupt', 'focus_resume', 'focus_extend']
    .map((intent) => [intent, (db, text, deps) => focusAnswer(db, intent, text, deps)])),
};

/**
 * Phase 9: what was worked on that local day (the server's clock): active minutes in focus by task,
 * of sessions started that day (one running now counted to now), and the tasks finished that day. Reads only.
 */
function workedOn(db, now, text) {
  const [, today, yesterday] = normalizeUtterance(text).match(WORKED_ON);
  const day = today ?? yesterday;
  const from = midnight(day === 'today' ? now : midnight(now) - 1);
  const to = day === 'today' ? now + 1 : midnight(now);
  const minutes = new Map();
  for (const s of db.prepare('SELECT task_id, state, active_ms, settled_at, until FROM focus_sessions WHERE started_at >= ? AND started_at < ? ORDER BY started_at, rowid').all(from, to)) {
    const active = s.state === 'running' ? s.active_ms + Math.max(0, Math.min(now, s.until ?? now) - s.settled_at) : s.active_ms;
    minutes.set(s.task_id, (minutes.get(s.task_id) ?? 0) + active);
  }
  const title = (id) => db.prepare('SELECT title FROM tasks WHERE id = ?').get(id).title;
  const worked = [...minutes].map(([taskId, ms]) => ({ task_id: taskId, minutes: Math.floor(ms / 60000) })).filter((w) => w.minutes > 0)
    .sort((a, b) => b.minutes - a.minutes);
  const finished = db.prepare("SELECT id, title FROM tasks WHERE status = 'done' AND completed_at >= ? AND completed_at < ? ORDER BY completed_at, rowid").all(from, to);
  const spoken = workedWords({ day, worked: worked.map((w) => ({ title: title(w.task_id), minutes: w.minutes })), finished: finished.map((t) => t.title) });
  return { spoken, items: [], data: { day, worked, finished: finished.map((t) => t.id) } };
}

const ANSWERS = {
  worked_on: (db, now, deps) => workedOn(db, now, deps.text ?? ''),
  plan_today: planToday, whats_next: whatsNext,
  nudges_read: (db, now, deps) => needsYou(db, now, { dayClear: deps.dayClear }),
  nudge_repeat: (db, now) => repeatOne(db, now),
  nudge_why: (db, now) => whyOne(db, now),
  nudge_none: () => noneSaid(),
  // 8a: read only.
  checkpoint_alone: () => ({ spoken: 'Say ‘checkpoint’ and then what to remember.', items: [], action: 'none' }),
  memory_alone: () => ({ spoken: ASK_WORDS, items: [], action: 'none' }),
  resume: resumeAnswer,
  projects: (db) => ({ spoken: listWords(projectRows(db)), items: [] }),
};

/** The P5 questions: deps.today(now), deps.obligations(now), deps.check(now, query), deps.explain(now). */
const QUESTIONS = {
  next_action: (text, deps) => nextActionAnswer(deps.today(deps.now), deps.now),
  freedom: (text, deps) => freedomAnswer(deps.today(deps.now), deps.now),
  time_for: timeForAnswer,
  evening_off: (text, deps) => eveningAnswer(deps),
  obligations: (text, deps) => obligationsAnswer(deps.obligations(deps.now), deps.now, text),
  why: (text, deps) => whyAnswer(deps.explain(deps.now), deps.now),
  brief_morning: (text, deps) => briefAnswer('brief_morning', deps.briefing(deps.now, 'morning')),
  brief_evening: (text, deps) => briefAnswer('brief_evening', deps.briefing(deps.now, 'evening')),
  brief_week: (text, deps) => {
    const week = deps.briefing(deps.now, 'week');
    return { spoken: week.spoken, topic: 'brief_week', items: [], data: { kind: 'week', lines: week.lines, suggestion: week.suggestion, status: week.status } };
  },
  // 8b: read through deps.loops(now) (loops-store.js readOpenLoops); they write nothing.
  open_loops: (text, deps) => {
    const answer = deps.loops(deps.now);
    return { spoken: answer.said, topic: 'open_loops', items: [], data: { complete: answer.complete, unknowns: answer.unknowns, counts: countsOf(answer) } };
  },
  waiting_list: (text, deps) => waitingAnswer(deps),
  // Phase 10: something easy, read through deps.easy(now) (today.js readEasy): writes nothing.
  easy_now: (text, deps) => {
    const easy = deps.easy(deps.now);
    const items = easy.tasks.map((t) => taskItem(t.id, t.title, null, null));
    return { spoken: easyWords(easy.tasks, { home: easy.home, freeUntil: easy.free_until }), topic: 'easy_now', items, data: easy };
  },
  // Phase 10: what needs doing at home, read through deps.upkeep(now) (upkeep-store.js readUpkeep).
  upkeep_list: (text, deps) => {
    const today = deps.upkeep(deps.now);
    return { spoken: choreListWords(today), topic: 'upkeep_list', items: [], data: today && { session: today.session.map((x) => x.id), past: today.past.map((x) => x.id) } };
  },
  // Phase 9: what was remembered, read through deps.memories(now, query, filters) (memory-store.js findMemories); it writes nothing.
  memory_find: (text, deps) => {
    const sentence = normalizeUtterance(text);
    const decided = sentence.match(FIND_DECIDED);
    const { memories, count } = deps.memories(deps.now, (decided ?? sentence.match(FIND))[1], decided ? { kind: 'decision' } : {});
    return { spoken: foundWords({ rows: memories, count }, deps.now), topic: 'memory_find', items: [], data: { count, ids: memories.map((m) => m.id) } };
  },
};

/** The brief or the review (briefing.js, read through deps.briefing): its spoken form, its lines as data. */
const briefAnswer = (topic, brief) => ({ spoken: brief.spoken, topic, items: [], data: { kind: brief.kind, lines: brief.lines, status: brief.status } });

/**
 * Answer an intent from the database as it is now: the stored plan, read as it is (reading never
 * plans; every write and the server's tick do). `day_start` first starts the day through
 * `deps.startDay(now, { source: 'voice' })` (once a day: said again, it only says when), then reads
 * today's plan. The questions of P5 are answered from `deps` (today.js, bound by the route): they
 * write nothing; `text` is the sentence (a length is read from it).
 * The commands of P6 write through `deps.reset(now)`, `deps.take(now, query)` and `deps.undo(id, now)`
 * (reset.js, time-off.js, undo.js, bound to the sentence): `action` is 'updated' or 'created' when
 * they changed something, 'none' when not; a refusal says that nothing was changed.
 * deps = { now, startDay?, today?(now), obligations?(now), check?(now, query), explain?(now), reset?, take?, undo?, text? }
 * @returns {{ spoken: string, results: [{ type: 'day', … }?, { type: 'answer', action: 'found', topic, items: [{ type: 'task'|'event', id, title, start_ts, end_ts }], data? }] }}
 */
export function runIntent(db, intent, deps) {
  const { now, startDay } = deps;
  if (intent === 'day_start') {
    const started = startDay(now, { source: 'voice' });
    const { spoken, items } = planToday(db, now);
    const when = `Your day started at ${sayTime(started.started_at)}.`;
    return {
      spoken: `${started.already_started ? '' : 'Good morning. '}${when} ${spoken}`,
      results: [
        { type: 'day', action: started.already_started ? 'already_started' : 'started', day: started.day, started_at: started.started_at },
        { type: 'answer', action: 'found', topic: 'plan_today', items },
      ],
    };
  }
  if (intent === 'choice') return choiceAnswer(db, deps);
  if (COMMANDS[intent]) {
    const { spoken, topic, action, items, data, ask, keep, result } = COMMANDS[intent](db, deps.text ?? '', deps);
    return { spoken, results: [result ?? { type: 'answer', action, topic, items, data }], ...(ask ? { ask } : {}), ...(keep ? { keep } : {}) };
  }
  if (QUESTIONS[intent]) {
    const { spoken, topic, items, data } = QUESTIONS[intent](deps.text ?? '', deps);
    return { spoken, results: [{ type: 'answer', action: 'found', topic, items, data }] };
  }
  // "Found", unless nothing was said to answer (nudge-voice.js NONE_SAID: review L6).
  const { spoken, items, data, action = 'found', ask } = ANSWERS[intent](db, now, deps);
  return { spoken, results: [{ type: 'answer', action, topic: intent, items, ...(data ? { data } : {}) }], ...(ask ? { ask } : {}) };
}
