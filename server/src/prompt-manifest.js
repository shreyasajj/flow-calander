// What each prompt sent to the model may hold, as a table a test holds the prompts to and Settings
// shows in plain words (docs/superpowers/plans/2026-12-17-phase-9.md, E5). Pure.

/** The most characters of an event's title a prompt holds. */
export const TITLE_MAX = 80;

/**
 * Each prompt: `holds`, the classes of data it may carry (keys the prompt test seeds a marker for),
 * `items`, the same in words, and `said`, one sentence for Settings.
 */
export const PROMPTS = {
  sort: {
    holds: ['thought', 'project.name'],
    items: ['The thought being sorted', 'Today\'s date and weekday', 'The names of your projects'],
    said: 'When Flow sorts a thought, the model is sent the thought, today\'s date and the names of your projects.',
  },
  draft: {
    holds: ['dialog', 'project.name', 'event.title', 'task.title'],
    items: [
      'The sentences of this dialog', 'Today\'s date and time', 'The names of your projects',
      'Up to 60 events: the title (cut to 80 characters), day, times, how it repeats and whether it comes from another calendar',
      'Up to 60 planned blocks: the task\'s title, times, priority and date',
    ],
    said: 'When the dialog drafts a task or an event, the model is sent what you said in it, today\'s date, the names of your projects, and the titles and times of your events and planned work.',
  },
};

/** What no prompt holds, in words. */
export const NEVER = [
  'Who or what a task waits on, and when to ask about it',
  'What you noted on a project or a session',
  'What you told Flow to remember',
  'What you keep up at home and when it was done',
  'How you said the day feels',
  'What Flow learned about how long work takes',
  'What Flow says about the last seven days',
  'The description or place of a task or an event',
  'Where your events are, and the ways there Flow remembers',
  'Where you are and what sensors said',
  'Attendees and addresses',
  'Any other thought you said',
  'Recent changes',
  'Tokens and settings',
];

/** An event's title as a prompt may hold it: control characters removed, whitespace collapsed, at most TITLE_MAX characters. */
export function cleanTitle(title) {
  const control = (c) => c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
  const plain = [...String(title ?? '')].map((ch) => (control(ch.codePointAt(0)) ? ' ' : ch)).join('').replace(/\s+/g, ' ').trim();
  return [...plain].slice(0, TITLE_MAX).join('').trim();
}
