process.env.TZ = 'UTC';
// Unit: the walk of Phase 9a (test/support/assistant-walk.js), seeds 1 to 40. Seeds 41 to 80 are
// assistant-properties-b.test.js: one file of 80 seeds peaked near the 600 MB walk budget (Phase 10, E1).
import { runWalk } from '../support/assistant-walk.js';

runWalk({
  from: 1,
  to: 40,
  suite: 'assistant-a',
  title: 'the assistant, as a service (seeds 1 to 40 × 80 steps)',
  // A little under the tallies measured on 2026-12-17 (seeds 1 to 40, peak and wall time in the E1 commit).
  // With the other file's, each is at least Phase 9's floor for the one file of 80 seeds.
  floors: {
    'acted on a name said whole': 150,
    'asked about two or three': 55,
    'four or more named': 45,
    'one-word near misses kept': 100,
    'answered by ordinal': 50,
    'answered by name': 13,
    'answers to a live question': 75,
    'references after a nudge': 90,
    'answered by never mind': 20,
    'questions left to lapse': 22,
    'references that acted': 125,
    'references with no subject': 240,
    'references after 15 minutes': 30,
    'memories added': 185,
    'memories added by a note with nowhere': 32,
    'recalls': 195,
    'recalls by a word said otherwise': 18,
    'overdue tasks put off': 17,
    'recalls that found nothing': 115,
    'deletes': 60,
    'forgets': 45,
    'undos': 72,
    'restarts': 105,
    'shared and kept as a thought': 45,
    'filings of a title holding a connective': 10,
  },
});
