import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Dialog from '../../src/components/Dialog.jsx';
import { TaskModal } from '../../src/components/Modals.jsx';
import VoiceModal from '../../src/components/Voice.jsx';
import { NudgeList } from '../../src/components/Nudges.jsx';
import { InboxPanel } from '../../src/components/Inbox.jsx';
import { installFakeServer } from '../fakeServer.js';

/** A button that opens a dialog with two fields and a Save, as the page's dialogs are. */
function Opener({ onClose = () => {} }) {
  const [open, setOpen] = useState(false);
  const close = () => { onClose(); setOpen(false); };
  return (
    <>
      <button onClick={() => setOpen(true)}>Open it</button>
      {open && (
        <Dialog title="A form" onClose={close}>
          <input aria-label="First" />
          <input aria-label="Second" />
          <button>Save</button>
        </Dialog>
      )}
    </>
  );
}

describe('<Dialog>', () => {
  it('is found by role and by its title, and is modal', async () => {
    render(<Opener />);
    await userEvent.click(screen.getByRole('button', { name: 'Open it' }));
    const dialog = screen.getByRole('dialog', { name: 'A form' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveFocus();
  });

  it('Escape closes it once', async () => {
    const onClose = vi.fn();
    render(<Opener onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open it' }));
    await userEvent.click(screen.getByRole('textbox', { name: 'Second' }));
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Tab from the last control goes to the first, and back', async () => {
    render(<Opener />);
    await userEvent.click(screen.getByRole('button', { name: 'Open it' }));
    const dialog = within(screen.getByRole('dialog'));
    await userEvent.tab();
    expect(dialog.getByRole('button', { name: 'Close dialog' })).toHaveFocus();
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    expect(dialog.getByRole('button', { name: 'Save' })).toHaveFocus();
    await userEvent.tab();
    expect(dialog.getByRole('button', { name: 'Close dialog' })).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(dialog.getByRole('button', { name: 'Save' })).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(dialog.getByRole('textbox', { name: 'Second' })).toHaveFocus();
  });

  it('Shift+Tab from the panel itself goes to the last control', async () => {
    render(<Opener />);
    await userEvent.click(screen.getByRole('button', { name: 'Open it' }));
    await userEvent.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus();
  });

  it('closing gives focus back to the button that opened it', async () => {
    render(<Opener />);
    const opener = screen.getByRole('button', { name: 'Open it' });
    await userEvent.click(opener);
    await userEvent.keyboard('{Escape}');
    expect(opener).toHaveFocus();
  });

  it('a tap outside closes it; a tap inside does not', async () => {
    const onClose = vi.fn();
    render(<Opener onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open it' }));
    await userEvent.click(screen.getByRole('heading', { name: 'A form' }));
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(document.querySelector('.modal-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('focus goes to the control it is given; a field that took it by itself keeps it', async () => {
    function Given() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open it</button>
          {open && <Dialog title="Given" onClose={() => setOpen(false)} initialFocus={{ current: document.getElementById('second') }}><input aria-label="First" /><input id="second" aria-label="Second" /></Dialog>}
        </>
      );
    }
    const { unmount } = render(<Given />);
    await userEvent.click(screen.getByRole('button', { name: 'Open it' }));
    // The ref is read on opening: the field is in the page by then only when it is the one given.
    expect(screen.getByRole('dialog')).toHaveFocus();
    unmount();
    render(<Dialog title="Typed" onClose={() => {}}><input aria-label="Name" autoFocus /></Dialog>);
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus();
  });

  it('a ref given for the first focus takes it', () => {
    function WithRef() {
      const ref = { current: null };
      return <Dialog title="Ref" onClose={() => {}} initialFocus={ref}><input aria-label="A" /><button ref={(n) => { ref.current = n; }}>Go</button></Dialog>;
    }
    render(<WithRef />);
    expect(screen.getByRole('button', { name: 'Go' })).toHaveFocus();
  });

  it('with focus moved out of it (to the page), Escape still closes it and Tab goes back in', async () => {
    const onClose = vi.fn();
    render(<Opener onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open it' }));
    document.activeElement.blur();
    expect(document.body).toHaveFocus();
    await userEvent.tab();
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close dialog' })).toHaveFocus();
    document.activeElement.blur();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    // Closed, it listens no more.
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('when what opened it is gone, closing puts focus on the main region', async () => {
    function Removed() {
      const [opener, setOpener] = useState(true);
      const [open, setOpen] = useState(false);
      return (
        <main tabIndex={-1}>
          {opener && <button onClick={() => setOpen(true)}>Open it</button>}
          {open && <Dialog title="Delete" onClose={() => setOpen(false)}><button onClick={() => setOpener(false)}>Delete it</button></Dialog>}
        </main>
      );
    }
    render(<Removed />);
    await userEvent.click(screen.getByRole('button', { name: 'Open it' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete it' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('with two open and focus on the page, only the top one reacts', async () => {
    const lower = vi.fn();
    const upper = vi.fn();
    render(
      <>
        <Dialog title="Lower" onClose={lower}><button>One</button></Dialog>
        <Dialog title="Upper" onClose={upper}><button>Two</button></Dialog>
      </>,
    );
    document.activeElement.blur();
    await userEvent.keyboard('{Escape}');
    expect([lower.mock.calls.length, upper.mock.calls.length]).toEqual([0, 1]);
    document.activeElement.blur();
    await userEvent.tab();
    expect(within(screen.getByRole('dialog', { name: 'Upper' })).getByRole('button', { name: 'Close dialog' })).toHaveFocus();
  });

  it('actions sit in the header before the close button', () => {
    render(<Dialog title="With actions" onClose={() => {}} actions={<button>Extra</button>}><p>Body</p></Dialog>);
    const buttons = within(document.querySelector('.modal-header')).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Extra', '✕']);
  });
});

describe('every dialog of the page is a dialog named by its heading and closes with Escape', () => {
  it('the task form', async () => {
    installFakeServer();
    const onClose = vi.fn();
    render(<TaskModal projects={[]} onClose={onClose} onSaved={() => {}} />);
    expect(screen.getByRole('dialog', { name: 'New task' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the voice dialog', async () => {
    installFakeServer();
    const onClose = vi.fn();
    render(<VoiceModal onClose={onClose} onResult={() => {}} />);
    expect(screen.getByRole('dialog', { name: 'Ask Flow AI' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the notifications panel (the list of what Flow said)', async () => {
    installFakeServer({ routes: { 'GET /nudges': { nudges: [], quiet_until: null } } });
    const onClose = vi.fn();
    render(<NudgeList onClose={onClose} onQuiet={() => {}} onCleared={() => {}} onAnswered={() => {}} />);
    expect(screen.getByRole('dialog', { name: 'Notifications' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the inbox', async () => {
    installFakeServer();
    const onClose = vi.fn();
    render(<InboxPanel inbox={{ captures: [] }} onClose={onClose} refresh={() => {}} notify={() => {}} />);
    expect(screen.getByRole('dialog', { name: 'Inbox' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
