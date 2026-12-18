// Loaded with --import into a server process a test starts (log-privacy.test.js): makes one route
// fail with an error whose message holds the test's marker, so the test can see that no log line
// repeats it. FLOW_TEST_FAULT_SQL: a statement whose SQL holds this text throws when prepared;
// FLOW_TEST_FAULT_PAGE: serving the page throws. Read only here, never in src.
import Database from 'better-sqlite3';
import express from 'express';

const marker = process.env.FLOW_TEST_FAULT_MARKER ?? 'fault';
const sql = process.env.FLOW_TEST_FAULT_SQL;
if (sql) {
  const prepare = Database.prototype.prepare;
  Database.prototype.prepare = function prepareOrFail(text, ...rest) {
    if (String(text).includes(sql)) throw new Error(`the test's own fault: ${marker}`);
    return prepare.call(this, text, ...rest);
  };
}
if (process.env.FLOW_TEST_FAULT_PAGE) {
  express.response.sendFile = function sendFileOrFail() {
    throw new Error(`the test's own fault: ${marker}`);
  };
}
