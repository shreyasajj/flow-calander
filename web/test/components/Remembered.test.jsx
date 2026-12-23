import { describe, it, expect } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Remembered, { memoryDay } from '../../src/components/Remembered.jsx';
import { installFakeServer, fail, offline, projectRow } from '../fakeServer.js';

// Fixed moments, so nothing here depends on the clock.
const DEC3 = new Date(2026, 11, 3, 10, 0).getTime();
const DEC9 = new Date(2026, 11, 9, 18, 30).getTime();

const memory = (over = {}) => ({ id: 'm1', kind: 'note', text: 'The stopcock is under the sink.', project_id: null, source: 'said', created_at: DEC9, updated_at: DEC9, ...over });
const LIST = [
  memory(),
  memory({ id: 'm2', kind: 'decision', text: 'We rent the bigger van.', project_id: 'p1', source: 'typed', created_at: DEC3, updated_at: DEC3 }),
];
const PROJECTS = [projectRow({ id: 'p1', name: 'Launch' }), projectRow({ id: 'p2', name: 'Garden', status: 'paused' }), projectRow({ id: 'p3', name: 'Old', status: 'done' })];

function setup({ routes = {}, props = {} } = {}) {
  const server = installFakeServer({ routes: { 'GET /memories': (req) => (new URL(req.url).searchParams.has('q') ? { memories: [], count: 0 } : { memories: LIST, count: 2 }), ...routes } });
  const utils = render(<Remembered projects={PROJECTS} {...props} />);
  return { server, ...utils };
}
const sent = (server, method, path) => server.calls.filter((c) => c.method === method && c.path === path);
const row = (text) => screen.getByText(text).closest('li');

describe('<Remembered>', () => {
  it('the list, newest first, with its day, decisions marked and the project it is filed under, under the line that says what it is', async () => {
    setup();
    expect(screen.getByText('Your own words, kept to find again. They change nothing in the plan.')).toBeInTheDocument();
    const items = await screen.findAllByRole('listitem');
    expect(items.map((li) => li.querySelector('.memory-text').textContent)).toEqual(['The stopcock is under the sink.', 'We rent the bigger van.']);
    expect(within(items[0]).getByText(memoryDay(DEC9))).toBeInTheDocument();
    expect(within(items[0]).queryByText('Decision')).toBeNull();
    expect(within(items[1]).getByText('Decision')).toBeInTheDocument();
    expect(within(items[1]).getByText('Launch')).toBeInTheDocument();
  });

  it('a day is the date with its year, whatever the clock says', () => {
    // Review L11: judged against the words themselves, in the two English orders a machine may use.
    expect(['Dec 3, 2026', '3 Dec 2026']).toContain(memoryDay(DEC3));
    expect(['Dec 9, 2026', '9 Dec 2026']).toContain(memoryDay(DEC9));
  });

  it('nothing remembered yet says how to remember something', async () => {
    setup({ routes: { 'GET /memories': { memories: [], count: 0 } } });
    expect(await screen.findByText('Nothing remembered yet. Say or type “remember that …”, or write it here.')).toBeInTheDocument();
  });

  it('a list that cannot be read says so', async () => {
    setup({ routes: { 'GET /memories': fail(500, 'boom') } });
    expect(await screen.findByText('Couldn\'t load what is remembered.')).toBeInTheDocument();
  });

  it('more than a page: Show earlier reads the next one', async () => {
    const page = [memory({ id: 'm1', created_at: DEC9 })];
    const { server } = setup({ routes: { 'GET /memories': (req) => (new URL(req.url).searchParams.has('before') ? { memories: [memory({ id: 'm2', text: 'Older words here.', created_at: DEC3 })], count: 2 } : { memories: page, count: 2 }) } });
    await userEvent.click(await screen.findByRole('button', { name: 'Show earlier' }));
    expect(await screen.findByText('Older words here.')).toBeInTheDocument();
    expect(new URL(server.calls.at(-1).url).searchParams.get('before')).toBe(String(DEC9));
    // Review L8: and its id, so memories kept in the same moment are not skipped (an older server ignores it).
    expect(new URL(server.calls.at(-1).url).searchParams.get('before_id')).toBe('m1');
    expect(screen.queryByRole('button', { name: 'Show earlier' })).toBeNull();
  });

  it('an earlier page that cannot be read says so', async () => {
    setup({ routes: { 'GET /memories': (req) => (new URL(req.url).searchParams.has('before') ? fail(500, 'boom')() : { memories: [memory()], count: 2 }) } });
    await userEvent.click(await screen.findByRole('button', { name: 'Show earlier' }));
    expect(await screen.findByText('Couldn\'t load what is remembered.')).toBeInTheDocument();
  });

  it('typing searches the server after a pause; what it finds is listed; nothing found says so; clearing shows the list again', async () => {
    const { server } = setup({ routes: { 'GET /memories': (req) => {
      const q = new URL(req.url).searchParams.get('q');
      if (q === null) return { memories: LIST, count: 2 };
      return q === 'stopcock' ? { memories: [LIST[0]], count: 1 } : { memories: [], count: 0 };
    } } });
    await screen.findByText('We rent the bigger van.');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Find' }), 'stopcock');
    await waitFor(() => expect(screen.queryByText('We rent the bigger van.')).toBeNull());
    expect(screen.getByText('The stopcock is under the sink.')).toBeInTheDocument();
    // Asked once, for the whole word, not once a letter.
    expect(server.calls.filter((c) => new URL(c.url).searchParams.has('q')).map((c) => new URL(c.url).searchParams.get('q'))).toEqual(['stopcock']);
    await userEvent.clear(screen.getByRole('searchbox', { name: 'Find' }));
    await userEvent.type(screen.getByRole('searchbox', { name: 'Find' }), 'plumber');
    expect(await screen.findByText('Nothing remembered matches that.')).toBeInTheDocument();
    await userEvent.clear(screen.getByRole('searchbox', { name: 'Find' }));
    expect(await screen.findByText('We rent the bigger van.')).toBeInTheDocument();
  });

  it('review M1: a search asks for as many as the server gives; all it found are listed; more than that are counted', async () => {
    const many = (n) => Array.from({ length: n }, (_, i) => memory({ id: `f${i}`, text: `Van note ${i}.`, created_at: DEC9 - i, updated_at: DEC9 - i }));
    const { server } = setup({ routes: { 'GET /memories': (req) => {
      const q = new URL(req.url).searchParams.get('q');
      if (q === null) return { memories: LIST, count: 2 };
      return q === 'van' ? { memories: many(8), count: 8 } : { memories: many(20), count: 23 };
    } } });
    await screen.findByText('We rent the bigger van.');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Find' }), 'van');
    expect(await screen.findByText('Van note 7.')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(8);
    expect(screen.queryByText(/more match/)).toBeNull();
    expect(new URL(server.calls.find((c) => new URL(c.url).searchParams.has('q')).url).searchParams.get('limit')).toBe('20');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Find' }), ' note');
    expect(await screen.findByText('3 more match. Add a word to find them.')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(20);
  });

  it('a search that fails says so', async () => {
    setup({ routes: { 'GET /memories': (req) => (new URL(req.url).searchParams.has('q') ? fail(500, 'boom')() : { memories: LIST, count: 2 }) } });
    await screen.findByText('We rent the bigger van.');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Find' }), 'van');
    expect(await screen.findByText('Couldn\'t search: boom')).toBeInTheDocument();
  });

  it('words written here are remembered, and the list is read again', async () => {
    const { server } = setup({ routes: { 'POST /memories': { memory: memory({ id: 'm3' }), journal: { id: 'j1', summary: 'A note remembered', undoable: true } } } });
    await screen.findByText('We rent the bigger van.');
    expect(screen.getByRole('button', { name: 'Remember' })).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: 'Remember' }), '  The boiler code is 4471. ');
    await userEvent.click(screen.getByRole('button', { name: 'Remember' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Remember' })).toHaveValue(''));
    expect(sent(server, 'POST', '/memories')[0].body).toEqual({ text: 'The boiler code is 4471.' });
    await waitFor(() => expect(sent(server, 'GET', '/memories')).toHaveLength(2));
  });

  it('asked from a shortcut, the field to remember takes the focus', async () => {
    setup({ props: { focusAdd: true } });
    expect(screen.getByRole('textbox', { name: 'Remember' })).toHaveFocus();
  });

  it('a refusal to remember is said, and the words stay', async () => {
    setup({ routes: { 'POST /memories': offline() } });
    await screen.findByText('We rent the bigger van.');
    await userEvent.type(screen.getByRole('textbox', { name: 'Remember' }), 'The boiler code is 4471.');
    await userEvent.click(screen.getByRole('button', { name: 'Remember' }));
    expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Remember' })).toHaveValue('The boiler code is 4471.');
  });

  it('an edit is saved in place (and the undo line can take it back); Cancel keeps the words', async () => {
    const { server } = setup({ routes: { 'PATCH /memories/m1': { memory: memory({ text: 'The stopcock is under the stairs.' }), journal: { id: 'j2', summary: 'A remembered note changed', undoable: true } } } });
    await screen.findByText('We rent the bigger van.');
    await userEvent.click(within(row('The stopcock is under the sink.')).getByRole('button', { name: 'Edit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(within(row('The stopcock is under the sink.')).getByRole('button', { name: 'Edit' }));
    const box = screen.getByRole('textbox', { name: 'Change what is remembered' });
    await userEvent.clear(box);
    await userEvent.type(box, 'The stopcock is under the stairs.');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Change what is remembered' })).toBeNull());
    expect(sent(server, 'PATCH', '/memories/m1')[0].body).toEqual({ text: 'The stopcock is under the stairs.' });
    expect(sent(server, 'GET', '/memories')).toHaveLength(2);
  });

  it('a refused edit is said on its row', async () => {
    setup({ routes: { 'PATCH /memories/m1': fail(400, 'Text is too long') } });
    await screen.findByText('We rent the bigger van.');
    await userEvent.click(within(row('The stopcock is under the sink.')).getByRole('button', { name: 'Edit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Couldn\'t change it: Text is too long')).toBeInTheDocument();
  });

  it('under More: filed under an open project or none; a decision stays marked, with no button to change its kind', async () => {
    const { server } = setup({ routes: { 'PATCH /memories/m1': { memory: memory(), journal: null }, 'PATCH /memories/m2': { memory: memory(), journal: null } } });
    await screen.findByText('We rent the bigger van.');
    await userEvent.click(within(row('We rent the bigger van.')).getByRole('button', { name: 'More' }));
    expect(screen.queryByRole('button', { name: /Make it a/ })).toBeNull();
    const fileUnder = within(row('We rent the bigger van.')).getByRole('combobox', { name: 'File under' });
    // Open projects only: a finished one is not offered.
    expect(within(fileUnder).getAllByRole('option').map((o) => o.textContent)).toEqual(['No project', 'Launch', 'Garden']);
    expect(fileUnder).toHaveValue('p1');
    await userEvent.selectOptions(fileUnder, 'p2');
    await userEvent.selectOptions(fileUnder, '');
    expect(sent(server, 'PATCH', '/memories/m1')).toEqual([]);
    expect(sent(server, 'PATCH', '/memories/m2').map((c) => c.body)).toEqual([{ project_id: 'p2' }, { project_id: null }]);
  });

  it('Delete is one tap and the undo line offers it back; reading again after an undo elsewhere', async () => {
    const { server, rerender } = setup({ routes: { 'DELETE /memories/m1': { ok: true, journal: { id: 'j3', summary: 'A remembered note deleted', undoable: true } } } });
    await screen.findByText('We rent the bigger van.');
    await userEvent.click(within(row('The stopcock is under the sink.')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(sent(server, 'DELETE', '/memories/m1')).toHaveLength(1));
    expect(sent(server, 'DELETE', '/memories/m1')[0].url).not.toContain('forget');
    await waitFor(() => expect(sent(server, 'GET', '/memories')).toHaveLength(2));
    rerender(<Remembered projects={PROJECTS} changed={1} />);
    await waitFor(() => expect(sent(server, 'GET', '/memories')).toHaveLength(3));
  });

  it('Forget for good says what it does and needs a second press; it cannot be undone', async () => {
    const { server } = setup({ routes: { 'DELETE /memories/m1': { ok: true, journal: { id: 'j4', summary: 'Something remembered was forgotten for good', undoable: false } } } });
    await screen.findByText('We rent the bigger van.');
    await userEvent.click(within(row('The stopcock is under the sink.')).getByRole('button', { name: 'More' }));
    await userEvent.click(screen.getByRole('button', { name: 'Forget for good…' }));
    expect(screen.getByText('This removes it and its history now. It cannot be undone. A thought in your inbox that it came from stays there; backups made before today still hold it.')).toBeInTheDocument();
    expect(sent(server, 'DELETE', '/memories/m1')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByText(/It cannot be undone/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Forget for good…' }));
    await userEvent.click(screen.getByRole('button', { name: 'Forget for good' }));
    await waitFor(() => expect(sent(server, 'DELETE', '/memories/m1')).toHaveLength(1));
    expect(new URL(sent(server, 'DELETE', '/memories/m1')[0].url).searchParams.get('forget')).toBe('1');
  });

  it('a memory filed under a project the page does not know shows no name', async () => {
    setup({ routes: { 'GET /memories': { memories: [memory({ project_id: 'gone' })], count: 1 } } });
    const item = await screen.findByRole('listitem');
    expect(item.querySelector('.memory-project')).toBeNull();
  });
});
