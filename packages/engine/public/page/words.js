/** A run and how it ended, in words. */

/** A time today, a date and a time before that. */
export function when(at) {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date().toDateString()) return time;
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + time;
}

/** `57 objects, read just now`. */
export const wasRead = (at) => 'read ' + (Date.now() - at.getTime() < 60_000 ? 'just now' : 'at ' + when(at));
export const objectsRead = (count, at) => count + (count === 1 ? ' object' : ' objects') + ', ' + wasRead(at);

/** Why there is nothing newer than what is on the screen. */
export const fromBefore = (why) => [...why, 'What you see is from before that'].map((words) => words.replace(/\.?$/, '.')).join(' ');

/** '' for a run that worked, `failed`, or the words for one that was ended from outside. */
export function howItEnded(run) {
  if (run.cancelled) return 'stopped';
  if (run.stream && run.stream.reason !== 'completed') return ENDED[run.stream.reason] || run.stream.reason;
  if (run.timedOut) return 'gave up waiting';
  if (run.nothingArrived) return 'nothing copied';
  return (run.tests ? testCount(run).failed === 0 : run.exitCode === 0) ? '' : 'failed';
}

export const foundNothing = (where, words) => where + ' has ' + (words.length > 1 ? 'all of these words' : 'that') + ' in it.';

/** From a run, which has each answer, or its line in History, which has the numbers. */
export const testCount = ({ tests }) => (Array.isArray(tests)
  ? { passed: tests.filter((t) => t.ok).length, failed: tests.filter((t) => !t.ok).length } : tests);

/** `1 of 3 tests failed`, `3 tests passed`, or '' for a run that had none. */
export function testsSaid(run) {
  if (!run.tests) return '';
  const { passed, failed } = testCount(run);
  const all = passed + failed;
  const tests = all === 1 ? ' test ' : ' tests ';
  return failed > 0 ? failed + ' of ' + all + tests + 'failed' : all + tests + 'passed';
}

/** `900 ms`, `4.2 s`, `3 min 5 s`. */
export function took(ms) {
  if (ms < 1000) return ms + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' s';
  return Math.floor(ms / 60000) + ' min ' + Math.round((ms % 60000) / 1000) + ' s';
}

export const programOf = (receipt) => (receipt && receipt.pipe && receipt.pipe[0].name === 'helm' ? 'Helm' : 'kubectl');

export const wentInto = (wrote) => wrote.bytes.toLocaleString('en-US') + (wrote.bytes === 1 ? ' byte' : ' bytes') + ' went into ' + wrote.path;

/** `reason` is what `kubectl proxy` said when it couldn't get to the cluster. */
export function notThere(name, reason) {
  const refused = /dial tcp (\S+): connect: connection refused/.exec(reason), unknown = /lookup ([^\s:]+).*: no such host/.exec(reason);
  return ['err', name + ' can\'t be reached', refused ? 'Nothing answers at ' + refused[1] + '. Is the cluster running?'
    : unknown ? 'There is no server called ' + unknown[1] + '. Are you on the right network or VPN?'
      : /timeout|deadline|no route to host|network is unreachable/i.test(reason) ? 'It didn\'t answer in time. Are you on the right network or VPN? (' + reason + ')' : reason];
}

/** Plain words for a stream's `reason`. The engine's name, said in a sentence. */
export const ENDED = {
  completed: 'ended on its own',
  stopped: 'stopped',
  disconnected: 'ended because the page went away',
  'service-stopped': 'ended because the engine stopped',
  deadline: 'ended at the one-hour limit',
};

/** kubectl reports it as an OCI runtime error, five colons deep. */
export function missingProgram(screen) {
  const m = /exec: "([^"]+)": (?:executable file not found|stat .*no such file)/.exec(screen);
  return m && ['warn', 'there is no "' + m[1] + '" in this container',
    'many images hold only their own program. kubectl debug -it <pod> --image=busybox --target=<container> adds a container with a shell to the pod'];
}

/** Only for a command that was approved: nothing else can have changed anything. */
export const notUndone = (receipt) => ['warn', 'stopped, not undone',
  programOf(receipt) + ' is gone, and anything it had already asked the cluster to do still happens'];
