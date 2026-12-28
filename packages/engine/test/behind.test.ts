import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { behind, localPort } from '../src/behind.js';
import type { KubeObject } from '../src/why.js';

const service = (spec: object): KubeObject => ({ apiVersion: 'v1', kind: 'Service', metadata: { name: 'web' }, spec } as KubeObject);
const pod = (spec: object, status = {}): KubeObject => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'web-1' }, spec, status } as KubeObject);

describe('what is behind an object', () => {
  it('is the pods it selects, in the words kubectl takes', () => {
    const deployment = { apiVersion: 'apps/v1', kind: 'Deployment', spec: { selector: {
      matchLabels: { app: 'web' }, matchExpressions: [
        { key: 'tier', operator: 'In', values: ['a', 'b'] }, { key: 'x', operator: 'NotIn', values: ['1'] }, { key: 'y', operator: 'Exists' }, { key: 'canary', operator: 'DoesNotExist' },
      ],
    } } } as KubeObject;
    expect(behind(deployment).selector).toBe('app=web,tier in (a,b),x notin (1),y,!canary');
    // These two have their labels right there.
    expect(behind(service({ selector: { app: 'web', tier: 'front' } })).selector).toBe('app=web,tier=front');
    expect(behind({ ...service({ selector: { app: 'web' } }), kind: 'ReplicationController' }).selector).toBe('app=web');
    // Such as one for something outside of the cluster.
    expect(behind(service({ type: 'ExternalName' })).selector).toBe('');
    expect(behind(pod({ containers: [] })).selector).toBe('');
  });

  it('is the ports that can be forwarded, each once', () => {
    expect(behind(service({ ports: [{ port: 53, protocol: 'UDP' }, { port: 53, protocol: 'TCP' }, { port: 9153 }] })).ports).toEqual([53, 9153]);
    const containers = [
      { name: 'app', ports: [{ containerPort: 8080 }, { containerPort: 9000, protocol: 'SCTP' }] },
      { name: 'no-ports' },
      { name: 'proxy', ports: [{ containerPort: 15000 }, { containerPort: 8080 }] },
    ];
    // An init container that goes on is a sidecar. Another one is gone by the time anybody forwards to it.
    const initContainers = [{ name: 'side', restartPolicy: 'Always', ports: [{ containerPort: 7000 }] }, { name: 'setup', ports: [{ containerPort: 1 }] }];
    expect(behind(pod({ containers, initContainers })).ports).toEqual([8080, 15000, 7000]);
    expect(behind({ kind: 'Deployment', spec: { template: { spec: { containers } } } } as KubeObject).ports).toEqual([8080, 15000]);
    expect(behind(pod({})).ports).toEqual([]);
  });

  it('is the container that stopped last, when there are several to choose from', () => {
    const ended = (name: string, finishedAt: string) => ({ name, lastState: { terminated: { exitCode: 1, finishedAt } } });
    const two = { containers: [{ name: 'app' }, { name: 'proxy' }] };
    expect(behind(pod(two, { containerStatuses: [ended('app', '2026-01-01T10:00:00Z'), ended('proxy', '2026-01-01T11:00:00Z')] })).restarted).toBe('proxy');
    expect(behind(pod(two, { containerStatuses: [{ name: 'app' }, { name: 'proxy' }], initContainerStatuses: [ended('setup', '2026-01-01T09:00:00Z')] })).restarted).toBe('setup');
    // With one container kubectl needs no name, and without a run before this one there is nothing to name.
    expect(behind(pod({ containers: [{ name: 'app' }] }, { containerStatuses: [ended('app', '2026-01-01T10:00:00Z')] })).restarted).toBeUndefined();
    expect(behind(pod(two, { containerStatuses: [{ name: 'app' }] })).restarted).toBeUndefined();
  });
});

describe('the containers of an object', () => {
  it('are named when there are several, with how each of them is', () => {
    const spec = { containers: [{ name: 'app' }, { name: 'proxy' }, { name: 'crashes' }], initContainers: [{ name: 'side', restartPolicy: 'Always' }, { name: 'setup' }, { name: 'later' }] };
    const status = {
      containerStatuses: [{ name: 'app', state: { waiting: { reason: 'PodInitializing' } } }, { name: 'proxy', state: { running: {} } }, { name: 'crashes', state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 1 } } }],
      initContainerStatuses: [{ name: 'side', state: { running: {} } }, { name: 'setup', state: { terminated: { exitCode: 0 } } }],
    };
    expect(behind(pod(spec, status)).containers).toEqual([
      { name: 'app', is: 'waiting' }, { name: 'proxy', is: 'running' }, { name: 'crashes', is: 'ended' },
      { name: 'side', is: 'running' }, { name: 'setup', is: 'ended', init: true }, { name: 'later', is: 'waiting', init: true },
    ]);
    // Of a Deployment nobody can say how they are: each of its pods has its own.
    expect(behind({ kind: 'Deployment', spec: { template: { spec: { containers: [{ name: 'app' }, { name: 'proxy' }] } } } } as KubeObject).containers).toEqual([{ name: 'app' }, { name: 'proxy' }]);
    expect(behind(pod({ containers: [{ name: 'app' }] }))).not.toHaveProperty('containers');
  });
});

describe('a port on this computer', () => {
  const open: net.Server[] = [];
  const listen = (port: number): Promise<number> => new Promise((resolve, reject) => {
    const server = net.createServer().once('error', reject);
    open.push(server);
    server.listen(port, '127.0.0.1', () => { resolve((server.address() as net.AddressInfo).port); });
  });
  afterEach(async () => { await Promise.all(open.splice(0).map((s) => new Promise((done) => { s.close(done); }))); });

  it('is the same one when anybody may have it, and otherwise 8000 further', async () => {
    const free = (): Promise<boolean> => Promise.resolve(true);
    expect(await localPort(5432, new Set(), free)).toBe(5432);
    expect(await localPort(80, new Set(), free)).toBe(8080);
    expect(await localPort(443, new Set(), free)).toBe(8443);
    expect(await localPort(80, new Set([8080]), free)).toBe(8081);
    expect(await localPort(65535, new Set([65535]), free)).toBe(0);
  });

  it('is the next one when something else listens there', async () => {
    const taken = await listen(0);
    const got = await localPort(taken, new Set());
    expect(got).toBeGreaterThan(taken);
    expect(got).toBeLessThan(taken + 20);
    // And it was really free: nothing of the app is still on it.
    expect(await listen(got)).toBe(got);
  });
});
