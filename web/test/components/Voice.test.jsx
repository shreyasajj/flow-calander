import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import VoiceModal from '../../src/components/Voice.jsx';
import { setPlatform } from '../../src/platform.js';
import { setServerUrl } from '../../src/api.js';
import { installFakeServer } from '../fakeServer.js';

describe('<VoiceModal>', () => {
  it('starts with shared text and turns it into a draft via the AI endpoint', async () => {
    setServerUrl('https://flow.example.com');
    const draft = { title: 'Book dentist', priority: 'medium' };
    const server = installFakeServer({ routes: { 'POST /ai/task': { draft } } });
    const onDraft = vi.fn();
    render(<VoiceModal initialText="book the dentist next week" onClose={vi.fn()} onDraft={onDraft} />);
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('book the dentist next week');
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(server.calls[0]).toMatchObject({ url: 'https://flow.example.com/api/ai/task', body: { text: 'book the dentist next week' } });
    expect(onDraft).toHaveBeenCalledWith(draft);
  });

  it('uses native device speech recognition when the host provides it', async () => {
    installFakeServer();
    const speech = {
      available: vi.fn().mockResolvedValue(true),
      listen: vi.fn(async ({ onPartial }) => { onPartial('mow the'); return 'mow the lawn on saturday'; }),
      stop: vi.fn().mockResolvedValue(),
    };
    setPlatform({ speech });
    render(<VoiceModal onClose={vi.fn()} onDraft={vi.fn()} />);
    expect(await screen.findByText(/device's speech recognition/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /tap to speak/i }));
    await waitFor(() => expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('mow the lawn on saturday'));
    expect(speech.listen).toHaveBeenCalledOnce();
  });

  it('prefers the self-hosted Whisper server when configured', async () => {
    installFakeServer();
    vi.stubGlobal('MediaRecorder', class { static isTypeSupported() { return true; } });
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn() }, configurable: true });
    // canRecord is evaluated at import time, so load a fresh module copy.
    vi.resetModules();
    const { default: FreshVoice } = await import('../../src/components/Voice.jsx');
    setPlatform({ speech: { available: vi.fn().mockResolvedValue(true), listen: vi.fn(), stop: vi.fn() } });
    render(<FreshVoice whisperEnabled onClose={vi.fn()} onDraft={vi.fn()} />);
    expect(screen.getByText(/your own Whisper server/)).toBeInTheDocument();
  });

  it('shows AI errors without closing', async () => {
    installFakeServer({ routes: { 'POST /ai/task': () => new Response(JSON.stringify({ error: 'Could not reach the AI model' }), { status: 502 }) } });
    const onDraft = vi.fn();
    render(<VoiceModal initialText="something" onClose={vi.fn()} onDraft={onDraft} />);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    expect(await screen.findByText('Could not reach the AI model')).toBeInTheDocument();
    expect(onDraft).not.toHaveBeenCalled();
  });
});
