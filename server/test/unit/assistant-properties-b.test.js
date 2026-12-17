process.env.TZ = 'UTC';
// Unit: the walk of Phase 9a (test/support/assistant-walk.js), seeds 41 to 80. Seeds 1 to 40 are
// assistant-properties.test.js: one file of 80 seeds peaked near the 600 MB walk budget (Phase 10, E1).
import { runWalk } from '../support/assistant-walk.js';

runWalk({
  from: 41,
  to: 80,
  suite: 'assistant-b',
  title: 'the assistant, as a service (seeds 41 to 80 × 80 steps)',
  // A little under the tallies measured on 2026-12-17 (seeds 41 to 80, peak and wall time in the E1 commit).
  // With the other file's, each is at least Phase 9's floor for the one file of 80 seeds.
  floors: {
    'acted on a name said whole': 170,
    'asked about two or three': 40,
    'four or more named': 35,
    'one-word near misses kept': 85,
    'answered by ordinal': 38,
    'answered by name': 19,
    'answers to a live question': 70,
    'references after a nudge': 90,
    'answered by never mind': 16,
    'questions left to lapse': 30,
    'references that acted': 120,
    'references with no subject': 220,
    'references after 15 minutes': 25,
    'memories added': 185,
    'memories added by a note with nowhere': 32,
    'recalls': 190,
    'recalls by a word said otherwise': 16,
    'overdue tasks put off': 23,
    'recalls that found nothing': 130,
    'deletes': 52,
    'forgets': 43,
    'undos': 83,
    'restarts': 93,
    'shared and kept as a thought': 44,
    'filings of a title holding a connective': 4,
  },
});
