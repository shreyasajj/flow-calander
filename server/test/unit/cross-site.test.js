// Unit: a write a browser could send from another site without asking first (src/cross-site.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simpleCrossSite, refuseCrossSite } from '../../src/cross-site.js';

const METHODS = ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE', 'post'];
const ORIGINS = [undefined, 'https://flow.example.com', 'https://elsewhere.example', 'null'];
const TYPES = [undefined, '', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'text/plain', 'text/plain;charset=UTF-8',
  'application/json', 'application/json; charset=utf-8', 'audio/webm', 'TEXT/PLAIN', 'Application/X-WWW-Form-Urlencoded'];
const SIMPLE = (type) => type === undefined || type === '' || ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain'].includes(type.split(';')[0].trim().toLowerCase());

test('the table: method × Origin × content type', () => {
  for (const method of METHODS) {
    for (const origin of ORIGINS) {
      for (const type of TYPES) {
        const headers = { ...(origin !== undefined ? { origin } : {}), ...(type !== undefined ? { 'content-type': type } : {}) };
        const expected = !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && origin !== undefined && SIMPLE(type);
        assert.equal(simpleCrossSite(method, headers), expected, `${method} ${origin} ${type}`);
      }
    }
  }
});

test('a GET is never refused', () => {
  for (const type of TYPES) assert.equal(simpleCrossSite('GET', { origin: 'https://elsewhere.example', 'content-type': type }), false);
});

test('no Origin is never refused', () => {
  for (const method of METHODS) for (const type of TYPES) assert.equal(simpleCrossSite(method, type === undefined ? {} : { 'content-type': type }), false);
});

test('the origin is never compared with the host: Flow\'s own origin with a form is refused like any other', () => {
  assert.equal(simpleCrossSite('POST', { origin: 'https://flow.example.com', host: 'flow.example.com', 'content-type': 'text/plain' }), true);
  assert.equal(simpleCrossSite('POST', { origin: 'https://elsewhere.example', host: 'flow.example.com', 'content-type': 'application/json' }), false);
});

test('the middleware answers 403 cross_site before anything reads the request, and passes the rest on', () => {
  let answered = null;
  const res = { status(code) { answered = { code }; return this; }, json(body) { answered.body = body; return this; } };
  let passed = 0;
  refuseCrossSite({ method: 'POST', headers: { origin: 'https://elsewhere.example' } }, res, () => { passed += 1; });
  assert.deepEqual([answered, passed], [{ code: 403, body: { error: 'Invalid request origin', code: 'cross_site' } }, 0]);
  refuseCrossSite({ method: 'POST', headers: { origin: 'https://elsewhere.example', 'content-type': 'application/json' } }, res, () => { passed += 1; });
  assert.equal(passed, 1);
});
