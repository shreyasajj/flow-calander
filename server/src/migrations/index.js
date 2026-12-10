// Every migration, in order. An explicit list (no directory scanning) so it is visible to the
// linter and to coverage.
import baseline from './001-baseline.js';
import captures from './002-captures.js';

export const MIGRATIONS = [baseline, captures];
