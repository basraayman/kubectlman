import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Bridge, ContextItem, Pod } from './bridge';

const LOG_LIMIT = 256_000;

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function App({ bridge }: { bridge: Bridge }) {
  const [contexts, setContexts] = useState<ContextItem[]>([]);
  const [context, setContext] = useState('');
  const [namespace, setNamespace] = useState('');
  const [draftNamespace, setDraftNamespace] = useState('');
  const [namespaces, setNamespaces] = useState<string[]>([]);
  const [pods, setPods] = useState<Pod[]>([]);
  const [pod, setPod] = useState<Pod | null>(null);
  const [container, setContainer] = useState('');
  const [contextStatus, setContextStatus] = useState('Loading kubeconfig…');
  const [namespaceError, setNamespaceError] = useState('');
  const [podError, setPodError] = useState('');
  const [loadingPods, setLoadingPods] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [log, setLog] = useState('');
  const [logStatus, setLogStatus] = useState('Choose Recent logs or Follow logs.');
  const [running, setRunning] = useState(false);
  const active = useRef<{ id: string; follow: boolean } | null>(null);
  const logPane = useRef<HTMLPreElement>(null);
  const scrollWithOutput = useRef(true);

  useEffect(() => {
    let current = true;
    bridge.contexts().then(({ current: currentName, items }) => {
      if (!current) return;
      setContexts(items);
      const selected = items.find(item => item.name === currentName);
      if (selected) {
        setContext(selected.name);
        setNamespace(selected.namespace);
        setDraftNamespace(selected.namespace);
        setLoadingPods(true);
      }
      setContextStatus(items.length ? '' : 'No contexts found. Add a cluster to your kubeconfig and reopen the app.');
    }, error => {
      if (current) setContextStatus(message(error));
    });
    return () => { current = false; };
  }, [bridge]);

  useEffect(() => {
    if (!context) return;
    let current = true;
    bridge.namespaces(context).then(items => {
      if (current) setNamespaces(items);
    }, error => {
      if (current) setNamespaceError(message(error));
    });
    return () => { current = false; };
  }, [bridge, context, refresh]);

  useEffect(() => {
    if (!context || !namespace) return;
    let current = true;
    bridge.pods(context, namespace).then(items => {
      if (current) {
        setPods(items);
        setLoadingPods(false);
      }
    }, error => {
      if (current) {
        setPodError(message(error));
        setLoadingPods(false);
      }
    });
    return () => { current = false; };
  }, [bridge, context, namespace, refresh]);

  useEffect(() => {
    const unsubscribe = bridge.onLog(event => {
      const session = active.current;
      if (!session || event.id !== session.id) return;
      if (event.text) {
        setLog(previous => (previous + event.text).slice(-LOG_LIMIT));
      }
      if (event.connected) {
        setLogStatus(session.follow ? 'Following' : 'Reading recent logs');
      }
      if (event.done) {
        active.current = null;
        setRunning(false);
        setLogStatus(event.error || (session.follow ? 'Stream ended. Select Follow logs to reconnect.' : 'Recent logs complete.'));
      }
    });
    return () => {
      unsubscribe();
      const session = active.current;
      active.current = null;
      if (session) void bridge.stopLogs(session.id).catch(() => {});
    };
  }, [bridge]);

  useLayoutEffect(() => {
    if (logPane.current && scrollWithOutput.current) {
      logPane.current.scrollTop = logPane.current.scrollHeight;
    }
  }, [log]);

  function stopLogs() {
    const session = active.current;
    active.current = null;
    setRunning(false);
    if (session) {
      setLogStatus('Log stream stopped.');
      void bridge.stopLogs(session.id).catch(() => {});
    }
  }

  function resetLogs() {
    stopLogs();
    setLog('');
    setLogStatus('Choose Recent logs or Follow logs.');
  }

  function resetPods() {
    resetLogs();
    setPod(null);
    setContainer('');
    setPods([]);
    setPodError('');
  }

  function selectContext(name: string) {
    const next = contexts.find(item => item.name === name);
    if (!next || next.name === context) return;
    resetPods();
    setNamespaces([]);
    setNamespaceError('');
    setContext(next.name);
    setNamespace(next.namespace);
    setDraftNamespace(next.namespace);
    setLoadingPods(true);
  }

  function selectNamespace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = draftNamespace.trim();
    setDraftNamespace(name);
    if (!name || name === namespace) return;
    resetPods();
    setNamespace(name);
    setLoadingPods(true);
  }

  async function startLogs(follow: boolean) {
    if (!pod || !container) return;
    stopLogs();
    const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
    active.current = { id, follow };
    scrollWithOutput.current = true;
    setLog('');
    setRunning(true);
    setLogStatus('Connecting…');
    try {
      await bridge.startLogs(id, context, namespace, pod.name, container, follow);
      // Stop again if selection changed before the desktop handled StartLogs.
      if (active.current?.id !== id) await bridge.stopLogs(id);
    } catch (error) {
      if (active.current?.id === id) {
        active.current = null;
        setRunning(false);
        setLogStatus(message(error));
      }
    }
  }

  return (
    <div className="workbench">
      <header className="top">
        <div className="brand">
          <div className="mark" aria-hidden="true">K</div>
          <div><h1>Kube Workbench</h1><p>Kubernetes desktop client</p></div>
        </div>
        <div className="controls">
          <label>Context
            <select value={context} onChange={event => selectContext(event.target.value)} disabled={!contexts.length}>
              {!context && <option value="">Select a context</option>}
              {contexts.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
            </select>
          </label>
          <form onSubmit={selectNamespace}>
            <label>Namespace
              <input value={draftNamespace} list="namespace-options" onChange={event => setDraftNamespace(event.target.value)} disabled={!context} />
            </label>
            <datalist id="namespace-options">
              {namespaces.map(name => <option key={name} value={name} />)}
            </datalist>
            <button type="submit" disabled={!draftNamespace.trim() || !context}>Go</button>
          </form>
        </div>
      </header>
      <div className="scope" aria-label="Active cluster scope">
        <span className={context ? 'dot active' : 'dot'} />
        {context ? <><strong>{context}</strong><span>/</span><span>{namespace}</span></> : 'No active context'}
      </div>
      {contextStatus && <p className="notice" role="status">{contextStatus}</p>}
      {namespaceError && <p className="notice" role="status">Namespace lookup: {namespaceError}. You can still enter a known namespace.</p>}

      <main className="workspace">
        <section className="panel" aria-labelledby="pod-heading">
          <div className="panel-header">
            <div><p className="eyebrow">Cluster resources</p><h2 id="pod-heading">Pods</h2></div>
            <button type="button" disabled={!context || loadingPods} onClick={() => {
              resetPods();
              setNamespaces([]);
              setNamespaceError('');
              setLoadingPods(true);
              setRefresh(value => value + 1);
            }}>Refresh</button>
          </div>
          {loadingPods ? <p className="notice" role="status">Loading pods…</p>
            : podError ? <p className="notice error" role="alert">{podError}</p>
              : !context ? <p className="notice">Select a context to browse its pods.</p>
                : !pods.length ? <p className="notice">No pods in {namespace}.</p>
                  : <div className="table-scroll">
                      <table>
                        <thead><tr><th>Name</th><th>Phase</th><th>Ready</th><th>Restarts</th></tr></thead>
                        <tbody>{pods.map(item => (
                          <tr key={item.name} className={item.name === pod?.name ? 'selected' : ''}>
                            <td><button className="pod-name" type="button" aria-pressed={item.name === pod?.name} onClick={() => {
                              if (item.name === pod?.name) return;
                              resetLogs();
                              setPod(item);
                              setContainer(item.containers[0] ?? '');
                            }}>{item.name}</button></td>
                            <td><span className={item.phase === 'Running' ? 'phase running' : 'phase'}>{item.phase}</span></td>
                            <td>{item.ready}/{item.total}</td>
                            <td>{item.restarts}</td>
                          </tr>
                        ))}</tbody>
                      </table>
                    </div>}
        </section>

        <section className="panel" aria-labelledby="logs-heading">
          <div className="panel-header">
            <div><p className="eyebrow">Container output</p><h2 id="logs-heading">Logs</h2></div>
          </div>
          {!pod ? <p className="notice">Select a pod to see its container logs.</p> : <>
            <p className="selection">{pod.name}</p>
            <div className="log-controls">
              <label>Container
                <select value={container} onChange={event => { resetLogs(); setContainer(event.target.value); }}>
                  {pod.containers.map(name => <option key={name} value={name}>{name}</option>)}
                </select>
              </label>
              <button type="button" disabled={!container || running} onClick={() => void startLogs(false)}>Recent logs</button>
              <button className="primary" type="button" disabled={!container || running} onClick={() => void startLogs(true)}>Follow logs</button>
              <button type="button" disabled={!running} onClick={stopLogs}>Stop logs</button>
            </div>
            <p className="log-status" role="status">{logStatus}</p>
            <pre ref={logPane} className="log-output" aria-label="Log output" tabIndex={0} onScroll={event => {
              const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
              scrollWithOutput.current = scrollHeight - scrollTop - clientHeight < 24;
            }}>{log || 'No log output.'}</pre>
          </>}
        </section>
      </main>
    </div>
  );
}
