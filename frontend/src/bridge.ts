export type ContextItem = { name: string; namespace: string };
export type ContextList = { current: string; items: ContextItem[] };
export type Pod = {
  name: string;
  phase: string;
  ready: number;
  total: number;
  restarts: number;
  containers: string[];
};
export type LogEvent = { id: string; text?: string; error?: string; connected?: boolean; done?: boolean };

export type Bridge = {
  contexts(): Promise<ContextList>;
  namespaces(context: string): Promise<string[]>;
  pods(context: string, namespace: string): Promise<Pod[]>;
  startLogs(id: string, context: string, namespace: string, pod: string, container: string, follow: boolean): Promise<void>;
  stopLogs(id: string): Promise<void>;
  onLog(listener: (event: LogEvent) => void): () => void;
};

declare global {
  interface Window {
    go?: { main: { App: {
      Contexts: Bridge['contexts'];
      Namespaces: Bridge['namespaces'];
      Pods: Bridge['pods'];
      StartLogs: Bridge['startLogs'];
      StopLogs: Bridge['stopLogs'];
    } } };
    runtime?: { EventsOn(name: string, fn: (event: LogEvent) => void): () => void };
  }
}

function app() {
  const binding = window.go?.main.App;
  if (!binding) throw new Error('Open Kube Workbench as a desktop app to use your kubeconfig.');
  return binding;
}

export const desktopBridge: Bridge = {
  contexts: async () => app().Contexts(),
  namespaces: async (...args) => app().Namespaces(...args),
  pods: async (...args) => app().Pods(...args),
  startLogs: async (...args) => app().StartLogs(...args),
  stopLogs: async (id) => app().StopLogs(id),
  onLog: (fn) => window.runtime?.EventsOn('kube:log', fn) ?? (() => {}),
};
