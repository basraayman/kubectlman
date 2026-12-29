import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, PODS, type Context, type LaunchOptions, type Rule, type Workbench } from './harness.js';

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

  it('is asked nothing before the page knows that, not even when it hears of it late', async () => {
    await open(EKS);
    await w.page.route('**/v1/plugins', async (r) => {
      const response = await r.fetch();
      await new Promise((go) => { setTimeout(go, 1000); });
      await r.fulfill({ response });
    });
    await w.reload();
    await w.sees('#signIn', /aws-stub/);
    await w.page.click('#footLog');
    await w.sees('#log', /./);
    expect(await w.page.textContent('#log')).not.toMatch(/api-resources|could be read/);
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

/** What every command comes to while nobody is signed in. */
const NOBODY: Rule = { match: '.', stderr: 'Error from server (InternalError): an error on the server\n', exit: 1 };

/** Allowed, and it fails. Mostly because the sign-in to the cloud has run out. */
describe.skipIf(!can)('a sign-in program that fails', PAGE, () => {
  const WORDS = 'You do not have an active account.\nPlease run:\n\n  $ gcloud auth login';
  const signedOut = async (): Promise<void> => {
    await open({ contexts: [{ name: 'my-gke', exec: 'gke-stub', program: `cat >&2 <<'END'\n${WORDS}\nEND\nexit 1` }], rules: [NOBODY] });
    await w.page.click('#signInAllow');
    await w.page.click('#signInConfirm');
    await w.sees('#signIn', /gke-stub could not sign you in to my-gke/);
  };

  it('has its own words on the screen, and nothing is said about all that did not work after that', async () => {
    await signedOut();
    expect(await w.page.textContent('#signInSaid')).toBe(WORDS);
    expect(await w.page.isVisible('#signInAllow')).toBe(false);
    await expect.poll(() => w.page.isVisible('#caps')).toBe(false);
    expect(await w.page.isVisible('#footSays')).toBe(false);
    await w.page.click('#footLog');
    await w.sees('#log', /api-resources/);
    expect(await w.page.textContent('#log')).not.toMatch(/could be read/);
  });

  it('is forgotten once it works, and the cluster is read again', async () => {
    await signedOut();
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#runStatus', /exit 1/);
    fs.writeFileSync(`${w.dir}/bin/gke-stub`, '#!/bin/sh\n');
    w.rules([]);
    await w.send();
    await w.sees('#stdout', /web-2/);
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
    await w.sees('#caps', /Pod/);
  });

  it('is noticed in something that is followed, when it was fine at the start', async () => {
    await open({ contexts: [{ name: 'my-gke' }], rules: [{ match: '^logs', unsigned: WORDS, stderr: 'error: getting credentials\n', exit: 1 }] });
    await w.type('kubectl logs -f web-1');
    // An answer after the failure would mean that somebody is signed in.
    await w.sees('#caps', /Pod/);
    await w.send();
    await w.sees('#signInSaid', /gcloud auth login/);
  });
});

/** It has a question for somebody, or sends them to a browser. In a terminal they would see that. */
describe.skipIf(!can)('a sign-in program that needs somebody', PAGE, () => {
  const TERMINAL = '#signInTerminal .xterm-rows';
  const log = 'echo run >> "$0.log"\n';
  const ASKS = `${log}[ -t 0 ] || { echo 'no terminal to ask on' >&2; exit 1; }
printf 'Code from your phone: ' >&2
read code
[ "$code" = 123456 ] || { echo 'That code is wrong.' >&2; exit 1; }
touch "$0.in"`;
  /** Like one that remembers: once somebody is in, it doesn't ask again. */
  const REMEMBERS = `[ -f "$0.in" ] && exit 0\n${ASKS}`;
  const DEVICE = `[ -f "$0.in" ] && exit 0\n${log}echo 'To sign in, open https://example.com/device?a=1 and enter ABCD-1234.' >&2
while [ ! -f "$0.in" ]; do sleep 0.1; done`;
  const SILENT = `[ -f "$0.in" ] && exit 0\n${log}while [ ! -f "$0.in" ]; do sleep 0.1; done`;
  const runs = (): number => fs.readFileSync(`${w.dir}/bin/aws-stub.log`, 'utf8').split('run').length - 1;
  const finish = (): void => fs.writeFileSync(`${w.dir}/bin/aws-stub.in`, '');
  const start = async (program: string, more: LaunchOptions = {}): Promise<void> => {
    await open({ contexts: [{ name: 'my-eks', exec: 'aws-stub', program }], current: 'my-eks', ...more });
    await w.page.click('#signInAllow');
    await w.page.click('#signInConfirm');
  };

  it('shows the question and takes the answer, and what waited for it goes on', async () => {
    await start(REMEMBERS);
    await w.sees('#signInText', /^aws-stub is signing you in to my-eks\. Answer it here\.$/);
    await w.sees(TERMINAL, /Code from your phone:/);
    await w.page.click('#signInTerminal');
    await w.page.keyboard.type('123456\n');
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
    await w.sees('#caps', /Pod/);
    // Once to find out that it wants a terminal, and once on one. The rest waited.
    expect(runs()).toBe(2);
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#stdout', /web-2/);
  });

  it('gives the command all of its time after that', async () => {
    await start(SILENT);
    await w.sees('#signInText', /my-eks/);
    // Longer than the five seconds that reading a cluster gets.
    await w.page.waitForTimeout(5500);
    finish();
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
    await w.sees('#caps', /Pod/);
  });

  it('says what the program said when the answer was wrong, and does not start it for the others', async () => {
    await start(ASKS, { rules: [NOBODY] });
    await w.sees(TERMINAL, /Code from your phone:/);
    await w.page.click('#signInTerminal');
    await w.page.keyboard.type('000000\n');
    await w.sees('#signIn', /aws-stub could not sign you in to my-eks/);
    await w.sees('#signInSaid', /That code is wrong\./);
    expect(await w.page.isVisible('#signInTerminal')).toBe(false);
    expect(runs()).toBe(2);
  });

  it('has a button for the link that the program gives', async () => {
    await start(DEVICE);
    await w.sees('#signInText', /^aws-stub is signing you in to my-eks\. This is what it says\.$/);
    await w.sees(TERMINAL, /enter ABCD-1234/);
    // Not for real: that would open a browser on the machine that runs this.
    const asked: string[] = [];
    await w.page.route('**/v1/sign-ins/*/open', async (r) => { asked.push(r.request().postData() ?? ''); await r.fulfill({ status: 204 }); });
    await w.page.click('#signInLinks button >> text=Open example.com');
    expect(asked).toEqual([JSON.stringify({ link: 'https://example.com/device?a=1' })]);
    finish();
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
    await w.sees('#caps', /Pod/);
  });

  it('is mentioned when it says nothing, because it may have opened a window', async () => {
    await start(SILENT);
    await w.sees('#signInText', /^aws-stub is signing you in to my-eks\. It may have opened a window for you\.$/);
    expect(await w.page.isVisible('#signInTerminal')).toBe(false);
  });

  it('can be stopped, for everything that waited for it', async () => {
    await start(REMEMBERS, { rules: [NOBODY] });
    await w.sees(TERMINAL, /Code from your phone:/);
    await w.page.click('#signInStop');
    await w.sees('#signIn', /aws-stub could not sign you in to my-eks/);
    await w.sees('#signInSaid', /^You cancelled it\.$/);
    expect(runs()).toBe(2);
    // And started again, with the next command.
    await w.type('kubectl get pods');
    await w.send();
    await w.sees(TERMINAL, /Code from your phone:/);
    expect(await w.page.isVisible('#signInSaid')).toBe(false);
  });

  it('comes back when somebody wants to try again, and not by itself', async () => {
    await start(REMEMBERS, { rules: [NOBODY] });
    await w.sees(TERMINAL, /Code from your phone:/);
    await w.page.click('#signInStop');
    await w.sees('#signIn', /could not sign you in to my-eks/);
    await w.type('kubectl get services -n shop');
    await w.page.click('#fName');
    await w.page.waitForTimeout(2500);
    expect(await w.page.isVisible('#signInTerminal')).toBe(false);
    expect(runs()).toBe(2);
    w.rules([]);
    await w.page.click('#signInAgain');
    await w.sees(TERMINAL, /Code from your phone:/);
    await w.page.keyboard.type('123456\n');
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
    await w.sees('#caps', /Service/);
  });

  it('goes away with the command it was for, when that is stopped', async () => {
    await start('');
    await w.sees('#caps', /Pod/);
    fs.writeFileSync(`${w.dir}/bin/aws-stub`, `#!/bin/sh\n${REMEMBERS}`);
    for (const line of ['kubectl get pods', 'kubectl logs -f web-1']) {
      await w.type(line);
      await w.send();
      await w.sees(TERMINAL, /Code from your phone:/);
      await w.page.click('#stopFollow');
      await w.sees('#runStatus', /stopped before it started/);
      await w.page.waitForSelector('#signInTerminal', { state: 'hidden' });
      await w.page.waitForTimeout(1500);
      expect(await w.page.isVisible('#signInTerminal')).toBe(false);
    }
    expect(w.ran().filter((words) => words.includes('logs'))).toEqual([]);
  });

  it('is still there after a reload', async () => {
    await start(REMEMBERS);
    await w.sees(TERMINAL, /Code from your phone:/);
    await w.reload();
    await w.sees(TERMINAL, /Code from your phone:/);
    await w.page.click('#signInTerminal');
    await w.page.keyboard.type('123456\n');
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
  });

  it('leaves the keyboard alone while somebody is typing', async () => {
    await start(DEVICE);
    await w.sees(TERMINAL, /enter ABCD-1234/);
    finish();
    await w.page.waitForSelector('#signIn', { state: 'hidden' });
    fs.rmSync(`${w.dir}/bin/aws-stub.in`);
    fs.writeFileSync(`${w.dir}/bin/aws-stub`, `#!/bin/sh\n${ASKS}`);
    await w.type('kubectl get pods');
    await w.page.click('#literal');
    await w.page.keyboard.press('Enter');
    await w.sees(TERMINAL, /Code from your phone:/);
    await w.page.keyboard.type(' -n shop');
    expect(await w.page.inputValue('#literal')).toMatch(/-n shop/);
  });

  it('says for which cluster it is, also when that is not the one in front, and that an assistant wants it', async () => {
    const contexts: Context[] = [{ name: 'my-eks', exec: 'aws-stub' }, { name: 'other-eks', exec: 'other-stub', program: REMEMBERS }];
    await start('', { contexts });
    await w.sees('#caps', /Pod/);
    await w.page.evaluate(async (command) => {
      const token = new URLSearchParams(location.hash.slice(1)).get('token') ?? '';
      const post = (url: string, body: unknown): Promise<Response> => fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      await post('/v1/plugins/grant', { command });
      void post('/v1/run', { text: 'kubectl get pods', vars: {}, targetId: 'other-eks', origin: { assistant: true } });
    }, 'other-stub');
    await w.sees('#signInText', /^other-stub is signing you in to other-eks, for a command of your assistant\. Answer it here\.$/);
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
    expect(await w.page.isVisible('#footSays')).toBe(false);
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
