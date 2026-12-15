import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from './App';
import type { Bridge, LogEvent, Pod } from './bridge';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const pod: Pod = { name: 'dns', phase: 'Running', ready: 1, total: 1, restarts: 0, containers: ['main', 'sidecar'] };

function setup(overrides: Partial<Bridge> = {}) {
  let onLog: (event: LogEvent) => void = () => {};
  const bridge = {
    contexts: vi.fn(async () => ({
      current: 'docker-desktop',
      items: [{ name: 'docker-desktop', namespace: 'default' }, { name: 'test', namespace: 'team' }],
    })),
    namespaces: vi.fn(async () => ['default', 'kube-system']),
    pods: vi.fn(async (_context: string, ns: string) => ns === 'kube-system' ? [pod] : []),
    startLogs: vi.fn<Bridge['startLogs']>(async () => {}),
    stopLogs: vi.fn<Bridge['stopLogs']>(async () => {}),
    onLog: (listener: (event: LogEvent) => void) => {
      onLog = listener;
      return () => { onLog = () => {}; };
    },
    ...overrides,
  } satisfies Bridge;
  render(<App bridge={bridge} />);
  return { bridge, emit: (event: LogEvent) => act(() => onLog(event)) };
}

async function openPod() {
  await screen.findByText('No pods in default.');
  fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'kube-system' } });
  fireEvent.click(screen.getByRole('button', { name: 'Go' }));
  fireEvent.click(await screen.findByRole('button', { name: 'dns' }));
}

test('switches context and uses its default namespace', async () => {
  const { bridge } = setup();
  await screen.findByText('No pods in default.');
  fireEvent.change(screen.getByLabelText('Context'), { target: { value: 'test' } });
  await screen.findByText('No pods in team.');
  expect(bridge.pods).toHaveBeenLastCalledWith('test', 'team');
});

test('allows a known namespace when namespace listing is forbidden', async () => {
  setup({ namespaces: async () => { throw new Error('Forbidden'); } });
  await screen.findByText(/Namespace lookup: Forbidden/);
  await openPod();
  expect(screen.getByLabelText('Container')).toBeTruthy();
});

test('starts scoped logs, stops old sessions, and ignores their late events', async () => {
  // Wails' custom scheme can expose getRandomValues but not randomUUID.
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const { bridge, emit } = setup();
  await openPod();
  fireEvent.change(screen.getByLabelText('Container'), { target: { value: 'sidecar' } });
  fireEvent.click(screen.getByRole('button', { name: 'Follow logs' }));
  await waitFor(() => expect(bridge.startLogs).toHaveBeenCalledTimes(1));
  const [id] = vi.mocked(bridge.startLogs).mock.calls[0];
  expect(bridge.startLogs).toHaveBeenCalledWith(id, 'docker-desktop', 'kube-system', 'dns', 'sidecar', true);
  emit({ id, text: 'live output\n' });
  expect(screen.getByText('live output')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Stop logs' }));
  expect(bridge.stopLogs).toHaveBeenCalledWith(id);
  emit({ id, text: 'late output' });
  expect(screen.queryByText(/late output/)).toBeNull();
});

test('reports a following connection even before logs arrive', async () => {
  const { bridge, emit } = setup();
  await openPod();
  fireEvent.click(screen.getByRole('button', { name: 'Follow logs' }));
  await waitFor(() => expect(bridge.startLogs).toHaveBeenCalledTimes(1));
  const [id] = vi.mocked(bridge.startLogs).mock.calls[0];
  const connected = { id, connected: true };
  emit(connected);
  expect(screen.getByText('Following')).toBeTruthy();
  expect(screen.getByText('No log output.')).toBeTruthy();
});

test('ignores a pod list that resolves after a context change', async () => {
  let finish: (pods: Pod[]) => void = () => {};
  const { bridge } = setup({
    pods: vi.fn<Bridge['pods']>(context =>
      context === 'test' ? Promise.resolve([]) : new Promise<Pod[]>(resolve => { finish = resolve; })),
  });
  await waitFor(() => expect(bridge.pods).toHaveBeenCalledWith('docker-desktop', 'default'));
  fireEvent.change(screen.getByLabelText('Context'), { target: { value: 'test' } });
  await screen.findByText('No pods in team.');
  await act(async () => finish([pod]));
  expect(screen.queryByRole('button', { name: 'dns' })).toBeNull();
});
