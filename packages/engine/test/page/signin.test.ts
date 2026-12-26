import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, PODS, type LaunchOptions, type Rule, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

/** What every command answers until the plugin is allowed, in kubectl's words. */
const DENIED: Rule = {
  match: '', unlessAllowed: '/aws-stub', exit: 1,
  stderr: 'Unable to connect to the server: getting credentials: plugin "aws-stub" not allowed: policy set to "DenyAll"\n',
};
const EKS: LaunchOptions = { contexts: [{ name: 'my-eks', exec: 'aws-stub' }], rules: [DENIED] };

/** A cloud cluster signs in with a helper program, and nothing runs until somebody allows it. */
describe.skipIf(!can)('a cluster that signs in with a helper program', PAGE, () => {
  it('calls the cluster what the list calls it', async () => {
    await open({ contexts: [{ name: 'gke_shop-1_europe-west4_web', exec: 'aws-stub' }], rules: [DENIED] });
    await w.sees('#tree .ctxname', /^web$/);
    await w.page.click('#signInAllow');
    await w.sees('#signInDialog', /a command targets the context web\./);
  });

  it('says which program and for which cluster, instead of that the cluster has no pods', async () => {
    await open(EKS);
    await w.sees('#signIn', /my-eks/);
    await w.sees('#signIn', /aws-stub/);
    expect(await w.page.textContent('#caps')).not.toMatch(/serves no resource/);
  });

  it('is allowed from the page, after reading what that means', async () => {
    await open(EKS);
    await w.page.click('#signInAllow');
    await w.sees('#signInDialog', /runs .*aws-stub on this machine, as you/);
    await w.page.click('#signInConfirm');
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
    expect(fs.readFileSync(w.dataFile('credential-plugins.json'), 'utf8')).toContain('/aws-stub');
    // And what the cluster offers is asked again, now that it can answer.
    await w.sees('#caps', /Pod/);
  });

  it('has nothing to browse before that, and browses by itself after', async () => {
    await open(EKS);
    await w.sees('#signIn', /my-eks/);
    await w.page.click('[data-rail=cluster]');
    await w.sees('#clusterNote', /allow the sign-in first/i);
    expect(await w.page.textContent('#clusterNote')).not.toMatch(/could not be browsed/);
    await w.page.click('#signInAllow');
    await w.page.click('#signInConfirm');
    await w.sees('#clusterTypes', /configmaps/);
    expect(await w.page.isVisible('#clusterNote')).toBe(false);
  });

  it('offers it when a command fails for want of it, then runs the command', async () => {
    await open(EKS);
    await w.type('kubectl get pods');
    await w.send();
    await w.page.click('#signInConfirm');
    await w.sees('#stdout', /web-2/);
  });

  it('grants nothing on Cancel', async () => {
    await open(EKS);
    await w.page.click('#signInAllow');
    await w.page.click('#signInCancel');
    expect(fs.existsSync(w.dataFile('credential-plugins.json'))).toBe(false);
    await w.sees('#signIn', /aws-stub/);
  });

  it('says that a program is not there, and offers nothing to allow', async () => {
    await open(EKS);
    fs.rmSync(`${w.dir}/bin/aws-stub`);
    await w.reload();
    await w.sees('#signIn', /my-eks signs in with aws-stub, which is in none of the folders on your PATH. Install it, then refresh the clusters/);
    expect(await w.page.isVisible('#signInAllow')).toBe(false);
    fs.writeFileSync(`${w.dir}/bin/aws-stub`, '#!/bin/sh\n', { mode: 0o755 });
    await w.page.click('#refreshTargets');
    await w.page.waitForSelector('#signInAllow', { state: 'visible' });
  });

  it('lists what is allowed in Preferences and takes it back', async () => {
    await open(EKS);
    await w.page.click('#signInAllow');
    await w.page.click('#signInConfirm');
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
    await w.page.click('#openPrefs');
    await w.page.click('[data-ptab=signin]');
    await w.sees('#prefPlugins', /aws-stub/);
    await w.page.click('#prefPlugins button:has-text("Revoke")');
    await w.sees('#prefPlugins', /not allowed/i);
    await w.page.click('#prefsClose');
    await w.sees('#signIn', /aws-stub/);
  });
});

/** Allowed, and it fails. Mostly because the sign-in to the cloud has run out. */
describe.skipIf(!can)('a sign-in program that fails', PAGE, () => {
  const WORDS = 'You do not have an active account.\nPlease run:\n\n  $ gcloud auth login';
  const SIGNED_OUT: Rule = { match: '.', unsigned: WORDS, stderr: 'error: getting credentials: exec: executable gke-stub failed with exit code 1\n', exit: 1 };
  const signedOut = async (): Promise<void> => {
    await open({ contexts: [{ name: 'my-gke', exec: 'gke-stub' }], rules: [SIGNED_OUT] });
    await w.page.click('#signInAllow');
    await w.page.click('#signInConfirm');
    await w.sees('#signIn', /gke-stub could not sign you in to my-gke/);
  };

  it('has its own words on the screen, and one reason for all that did not work', async () => {
    await signedOut();
    expect(await w.page.textContent('#signInSaid')).toBe(WORDS);
    expect(await w.page.isVisible('#signInAllow')).toBe(false);
    await w.sees('#discoveryNotes', /^discovery — You are not signed in to this cluster$/);
    expect(await w.page.isVisible('#caps')).toBe(false);
  });

  it('is forgotten once it works, and the cluster is read again', async () => {
    await signedOut();
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#runStatus', /exit 1/);
    w.rules([]);
    await w.send();
    await w.sees('#stdout', /web-2/);
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
    await w.sees('#caps', /Pod/);
    expect(await w.page.textContent('#discoveryNotes')).not.toMatch(/not signed in/);
  });

  it('is noticed in something that is followed', async () => {
    await open({ contexts: [{ name: 'my-gke' }], rules: [{ ...SIGNED_OUT, match: '^logs' }] });
    await w.type('kubectl logs -f web-1');
    await w.send();
    await w.sees('#signInSaid', /gcloud auth login/);
  });
});

/** A kubeconfig with a token in it works until the token runs out. */
describe.skipIf(!can)('a sign-in that the cluster no longer accepts', PAGE, () => {
  const REFUSED: Rule = { match: '.', refused: true, stderr: 'error: You must be logged in to the server (Unauthorized)\n', exit: 1 };
  const FINE: Rule = { match: '^get pods', stdout: PODS };

  it('is said in plain words, until it works again', async () => {
    await open({ contexts: [{ name: 'lab' }], rules: [REFUSED] });
    await w.sees('#signIn', /lab does not accept your sign-in.*expired/);
    expect(await w.page.isVisible('#signInAllow')).toBe(false);
    await w.sees('#discoveryNotes', /^discovery — The cluster did not accept your sign-in$/);
    w.rules([FINE]);
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
  });

  it('is noticed in the middle of the work, and is about that one cluster', async () => {
    await open({ contexts: [{ name: 'lab' }, { name: 'home' }], current: 'lab', rules: [FINE] });
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    expect(await w.page.isVisible('#signIn')).toBe(false);
    w.rules([REFUSED]);
    await w.send();
    await w.sees('#runStatus', /exit 1/);
    await w.sees('#signIn', /lab does not accept/);
    w.rules([FINE]);
    await w.page.selectOption('#targetPick', 'home');
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
  });

  it('is noticed in something that is followed', async () => {
    await open({ contexts: [{ name: 'lab' }], rules: [FINE] });
    await w.type('kubectl logs -f web-1');
    await w.page.waitForTimeout(400);
    expect(await w.page.isVisible('#signIn')).toBe(false);
    w.rules([{ ...REFUSED, match: '^logs' }]);
    await w.send();
    await w.sees('#signIn', /lab does not accept/);
  });
});
