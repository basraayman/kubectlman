import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InterpolationError, ParseError, splitLine } from '../src/command.js';
import { approvalWords, onlyReads, pipelineOf, pipelineText, readsOtherFiles, startPipeline, storableLine, weigh, type Pipeline } from '../src/pipeline.js';

const parts = (text: string) => splitLine(text)?.parts.map((p) => p.text);
const NODE = process.execPath;

describe('splitLine', () => {
  it('finds the programs of a line, and where the first one ends', () => {
    expect(parts('kubectl get pods | grep web | wc -l')).toEqual(['kubectl get pods', 'grep web', 'wc -l']);
    expect(parts('kubectl get pods|grep web')).toEqual(['kubectl get pods', 'grep web']);
    expect(parts('cat ~/x.yaml | k apply -f -')).toEqual(['cat ~/x.yaml', 'kubectl apply -f -']);
    expect(parts(`kubectl get pods -n {{ ns }} | awk '{print $1 "|" $2}'`)).toEqual(['kubectl get pods -n {{ ns }}', `awk '{print $1 "|" $2}'`]);
    expect(splitLine('kubectl get pods  | wc -l  > /x')!.rest).toBe('| wc -l  > /x');
    expect(splitLine('kubectl get pods < /x -o wide 2>&1 | wc -l')).toMatchObject({ parts: [{ text: 'kubectl get pods -o wide' }, {}], rest: '< /x 2>&1 | wc -l' });
  });

  it('finds where the output and the errors go, and where the input comes from', () => {
    for (const text of ['kubectl get pods > ~/a.txt', 'kubectl get pods >~/a.txt', 'kubectl get pods>~/a.txt', 'kubectl get pods 1> ~/a.txt']) {
      expect([text, splitLine(text)]).toMatchObject([text, { parts: [{ text: 'kubectl get pods' }], output: { to: '~/a.txt', append: false } }]);
    }
    expect(splitLine('kubectl get pods | sort >> "/tmp/my list.txt"')).toMatchObject({ output: { to: '"/tmp/my list.txt"', append: true } });
    expect(splitLine('kubectl apply -f - < /tmp/x.yaml')).toMatchObject({ parts: [{ text: 'kubectl apply -f -' }], input: '/tmp/x.yaml' });
    expect(splitLine('kubectl get pods 2>&1 | grep x')).toMatchObject({ parts: [{ text: 'kubectl get pods', errors: 'joined' }, { text: 'grep x' }] });
    expect(splitLine('kubectl get pods 2>/dev/null')).toMatchObject({ parts: [{ errors: 'dropped' }] });
    expect(splitLine('kubectl get pods 2> /dev/null | wc -l')).toMatchObject({ parts: [{ errors: 'dropped' }, { text: 'wc -l' }] });
  });

  it('leaves the same characters alone inside a value', () => {
    for (const text of [
      "kubectl exec web -- sh -c 'ls | wc -l > /tmp/n; true'", 'kubectl get pods -l "a in (b)"',
      "kubectl get pods -o jsonpath='{.items[?(@.x>1)].name}'", 'kubectl get pods -o jsonpath={.items[?(@.x>1||@.y)].name}',
      'kubectl annotate pod web note=a\\|b', 'kubectl get pods', 'kubectl get --raw /api/v1/pods?limit=1&continue=x',
    ]) expect([text, splitLine(text)]).toEqual([text, undefined]);
  });

  it('has a line of its own for one Helm command, which is no kubectl', () => {
    expect(splitLine('helm list -A')).toEqual({ parts: [{ text: 'helm list -A' }], rest: '' });
    expect(splitLine("helm upgrade web x/y --set 'a=b c'")!.parts).toEqual([{ text: "helm upgrade web x/y --set 'a=b c'" }]);
    expect(splitLine('helmfile sync')).toBeUndefined();
  });

  it('says what does not work here, and what is missing', () => {
    for (const [text, why] of [
      ['kubectl get pods && kubectl get svc', /"&&".*shell/], ['kubectl get pods; ls', /";"/], ['kubectl get pods &', /"&"/],
      ['kubectl get pods || true', /"\|\|"/], ['kubectl delete pod $(cat x)', /"\$\("/], ['kubectl apply -f - <<EOF', /"<<"/],
      ['kubectl get pods 2> /tmp/x', /2>&1/], ['kubectl get pods |', /nothing after/], ['| wc', /nothing before/], ['kubectl get pods | | wc', /nothing/],
      ['kubectl get pods >', /which file/], ['kubectl get pods > /a > /b', /one file/], ['kubectl get pods > /a | wc', /last/], ['kubectl get pods | wc < /a', /first/],
    ] as const) expect(() => splitLine(text), text).toThrow(why);
  });
});

describe('what a program may do without a question', () => {
  const free = (name: string, ...args: string[]) => onlyReads(name, args, 'linux');
  it('is print something', () => {
    for (const [name, ...args] of [
      ['grep', '-i', 'web'], ['grep', '-f', '/x'], ['head', '-5'], ['wc', '-l'], ['jq', '-r', '.items[].metadata.name'], ['cut', '-d', ' ', '-f1'], ['cat', '/tmp/x.yaml'],
      ['sort', '-k2', '-t', ',', '-rn'], ['sort'], ['uniq', '-c'], ['base64', '-d'], ['tr', '-d', 'a'], ['echo', 'hi'],
      ['awk', '{print $1}'], ['awk', '-F,', '$4 > 3 {print $1}'], ['awk', '-F', ':', '-v', 'a=b', 'NR > 1 || a'],
      ['sed', 's/web/app/g'], ['sed', '-n', '2,5p'], ['sed', '-E', 's|a/b|c|'], ['sed', '/error/d;s/a/b/'], ['sed', '-n', '-e', '/x/p'], ['sed', 's/[[:space:]][^,;]*/ /g'], ['sed', '/[a-z]\\/x/d'], ['sed', 's|[/]|.|'], ['sed', 's/\\[/(/'],
    ]) expect([name, args, free(name!, ...args)]).toEqual([name, args, true]);
  });
  it('is not writing a file, starting a program, or anything we do not know', () => {
    for (const [name, ...args] of [
      ['xargs', 'kubectl', 'delete'], ['tee', '/tmp/x'], ['sh', '-c', 'ls'], ['curl', 'http://x'], ['yq', '-i', '.a'], ['/usr/bin/grep', 'x'],
      ['sort', '-o', '/tmp/x'], ['sort', '-ro/tmp/x'], ['sort', '--output=/tmp/x'], ['sort', '--compress-program=sh'], ['uniq', '/a', '/b'], ['base64', '-i', '/a', '-o', '/b'],
      ['awk', '{print > "/tmp/x"}'], ['awk', '{print | "sh"}'], ['awk', 'BEGIN{system("ls")}'], ['awk', '-f', '/x'], ['awk', '"ls" | getline'], ['awk', '-i', 'inplace', '1'], ['awk'],
      ['sed', '-i', 's/a/b/', '/x'], ['sed', 's/a/b/w /tmp/x'], ['sed', 's/a/b/e'], ['sed', 'w /tmp/x'], ['sed', '-n', 'p', '-i'], ['sed', '1e ls'], ['sed', '-f', '/x'], ['sed', 's/a/b/;w x'],
      // Inside brackets a `/` ends nothing, so all of these are one command with a `w` at its end.
      ['sed', 's/[/]/;s/w /tmp/g'], ['sed', 's/[^/]/;s/w /tmp/g'], ['sed', 's/[]/]/;s/w /tmp/g'], ['sed', 's/[[:space:]/]/;s/w /tmp/g'], ['sed', 's/[\\/]/;s/w /tmp/g'], ['sed', '/[/]/p;s/w /tmp/g'],
      ['sed', 's/[/]/;/w x/p'], ['sed', 's|[|]|;s|w x|g'],
    ]) expect([name, args, free(name!, ...args)]).toEqual([name, args, false]);
    expect(onlyReads('sort', ['/O', 'x'], 'win32')).toBe(false);
    expect(onlyReads('cat', ['\\\\host\\share\\x'], 'win32')).toBe(false);
  });
});

describe('a file that a program reads by itself', () => {
  it('is noticed in every way it can be named, and an ordinary filter is none', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reads-'));
    const file = path.join(dir, 'config');
    await fs.writeFile(file, 'token: x\n');
    const reads = (...words: string[]) => readsOtherFiles({ steps: [{ name: 'kubectl', argv: ['get', 'pods'] }, { name: words[0]!, file: `/bin/${words[0]}`, argv: words.slice(1) }] }, dir);
    try {
      for (const w of [['cat', '-', file], ['cat', 'config'], ['grep', '-h', ':', '-', './config'], ['grep', `-f${file}`], ['grep', `--file=${file}`], ['grep', '-hr', 'x', '.'], ['grep', '--recursive', 'x'],
        ['diff', '-', '/x'], ['jq', '--rawfile', 'a', file, '$a'], ['jq', 'import "a" as $a; .'], ['awk', 'BEGIN{ARGV[1]="config";ARGC=2}{print}'], ['findstr', '/S', 'x', '*'], ['sort', '-', file]]) {
        expect([w, await reads(...w as [string])]).toEqual([w, true]);
      }
      for (const w of [['grep', '-i', 'web'], ['cut', '-d.', '-f1'], ['cut', '-d', '/', '-f2'], ['tr', '/', '.'], ['jq', '-r', '.items[].metadata.name'], ['awk', '{print $1}'], ['wc', '-l'], ['head', '-3'], ['sort', '-k2']]) {
        expect([w, await reads(...w as [string])]).toEqual([w, false]);
      }
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
});

describe('a line with more than one program', () => {
  let dir: string;
  let bin: string;
  const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);
  beforeAll(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kpipe-')));
    bin = path.join(dir, 'bin');
    await fs.mkdir(bin);
    // Only looked up in these tests, and not started.
    for (const name of ['grep', 'xargs', 'cat', 'kubectl']) await fs.writeFile(path.join(bin, exe(name)), '', { mode: 0o755 });
    await fs.writeFile(path.join(dir, 'there.txt'), 'old\n');
  });
  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const read = (text: string, vars: Record<string, string> = {}, cwd?: string) =>
    pipelineOf(splitLine(text)!, { vars, home: dir, path: ['relative', bin], ...(cwd !== undefined && { cwd }) });

  it('is every program with its own words, looked up in the PATH', async () => {
    expect(await read('kubectl get pods -n {{ns}} | grep "{{what}}"', { ns: 'shop', what: 'a | b' })).toEqual({
      steps: [{ name: 'kubectl', argv: ['get', 'pods', '-n', 'shop'] }, { name: 'grep', file: path.join(bin, exe('grep')), argv: ['a | b'] }],
    });
    expect((await read('cat ~/x.yaml | kubectl apply -f -')).steps[0]!.argv).toEqual([`${dir}/x.yaml`]);
  });

  it('is refused when a value would choose the program or a flag', async () => {
    await expect(read('kubectl get pods | {{p}} x', { p: 'sh' })).rejects.toThrow(InterpolationError);
    await expect(read('kubectl get pods | grep {{p}}', { p: '-f/etc/passwd' })).rejects.toThrow(InterpolationError);
    await expect(read('kubectl get pods | kubectl {{p}} -f -', { p: 'delete' })).rejects.toThrow(InterpolationError);
  });

  it('is refused without a kubectl, with one by its path, and with a program that is not there', async () => {
    for (const [text, why] of [
      ['cat /x | grep y', /no kubectl or helm/], [`kubectl get pods | ${path.join(bin, exe('kubectl')).replaceAll('\\', '\\\\')} delete -f -`, /just "kubectl"/],
      ['kubectl get pods | nosuchthing', /no program called nosuchthing/], ['kubectl get pods | ./grep x', /no program called/],
    ] as const) await expect(read(text), text).rejects.toThrow(why);
  });

  it('knows its file, and wants to be told where it is', async () => {
    const there = path.join(dir, 'there.txt');
    expect((await read('kubectl get pods > ~/there.txt')).output).toEqual({ path: there, append: false, exists: true });
    expect((await read('kubectl get pods >> ~/{{n}}.txt', { n: 'new' })).output).toEqual({ path: path.join(dir, 'new.txt'), append: true, exists: false });
    expect((await read('kubectl get pods > there.txt', {}, dir)).output).toMatchObject({ path: there });
    // Without quotes, which on Windows is a path full of backslashes.
    expect((await read(`kubectl get pods > ${there}`)).output).toMatchObject({ path: there });
    expect((await read('kubectl get pods > /dev/null')).output).toBe('nowhere');
    expect((await read('kubectl apply -f - < ~/there.txt')).input).toBe(there);
    for (const [text, why] of [
      ['kubectl get pods > there.txt', /which folder.*~\/there\.txt/s], ['kubectl get pods > ~/no/such/x', /no folder/], ['kubectl get pods > ~/bin', /not a file/],
      ['kubectl apply -f - < ~/missing.yaml', /no file/],
    ] as const) await expect(read(text), text).rejects.toThrow(why);
  });

  it('asks for all of it at once, and only when there is something to ask', async () => {
    const said = async (text: string) => { const w = weigh(await read(text), { plugins: [] }); return [w.decision, 'reason' in w ? w.reason : '']; };
    expect(await said('kubectl get pods | grep web')).toEqual(['allow', '']);
    expect(await said('kubectl get pods > /dev/null')).toEqual(['allow', '']);
    expect(await said('kubectl get pods | xargs kubectl delete')).toEqual(['confirm', expect.stringMatching(/xargs/)]);
    expect(await said('kubectl get pods > ~/there.txt')).toEqual(['confirm', expect.stringMatching(/replaces .*there\.txt/)]);
    expect(await said('kubectl get pods >> ~/there.txt')).toEqual(['confirm', expect.stringMatching(/adds to .*there\.txt/)]);
    expect(await said('kubectl get pods > ~/new.txt')).toEqual(['confirm', expect.stringMatching(/makes .*new\.txt/)]);
    expect(await said('kubectl get cm a -o yaml | kubectl replace -f - > ~/new.txt')).toEqual(['confirm', expect.stringMatching(/replace.*new\.txt/s)]);
    expect((await said('kubectl get pods | kubectl config view'))[0]).toBe('reject');
    expect((await said('kubectl get pods | kubectl apply -f - --token=x'))[0]).toBe('reject');
    expect(await said('kubectl exec -it web -- sh | grep x')).toEqual(['reject', expect.stringMatching(/terminal/)]);
    expect((await said('kubectl exec -i web -- sh | grep x'))[0]).toBe('reject');
    expect((await said('cat ~/there.txt | kubectl exec -i web -- sh'))[0]).toBe('confirm');
  });

  it('is approved as one thing: another word, program, file or operator is another line', async () => {
    const lines = [
      'kubectl get pods | xargs a', 'kubectl get pods | xargs b', "kubectl get pods '|' xargs a > /dev/null", 'kubectl get pods 2>&1 | xargs a',
      'kubectl get pods > ~/there.txt', 'kubectl get pods >> ~/there.txt', 'kubectl get pods > ~/new.txt', 'kubectl get pods < ~/there.txt',
    ];
    const words = await Promise.all(lines.map(async (l) => JSON.stringify(approvalWords(await read(l)))));
    expect(new Set(words).size).toBe(lines.length);
    await expect(read('kubectl get pods "a\0b" | grep x')).rejects.toThrow(ParseError);
  });

  it('reads back as the line it was', async () => {
    const text = `kubectl get pods 2>&1 | grep 'a | b' >> ${dir}/new.txt`;
    if (process.platform !== 'win32') expect(pipelineText(await read(text))).toBe(text);
    expect(pipelineText(await read('kubectl create secret generic db --from-literal=p=hunter2 | grep x'), true)).not.toContain('hunter2');
    expect(pipelineText(await read('kubectl get pods | xargs curl -H "Authorization: Bearer abcdefghijklmnop"'), true)).not.toContain('abcdefghijklmnop');
  });

  describe('with Helm in it', () => {
    it('is read like Helm does, with its files named in full', async () => {
      expect(await read('helm upgrade web ~/chart -n {{ns}} --set "a=b c"', { ns: 'shop' })).toEqual({
        steps: [{ name: 'helm', argv: ['upgrade', 'web', `${dir}/chart`, '-n', 'shop', '--set', 'a=b c'] }],
      });
      if (process.platform !== 'win32') expect((await read('helm lint chart', {}, '/work')).steps[0]!.argv).toEqual(['lint', '/work/chart']);
      expect((await read('helm template web x/y | kubectl diff -f - | grep web')).steps.map((s) => [s.name, s.file !== undefined])).toEqual([['helm', false], ['kubectl', false], ['grep', true]]);
    });

    it('is refused when a value would choose the command, and when it is no command of Helm', async () => {
      for (const text of ['helm {{p}} web', 'helm {{ p }} web', 'helm get {{p}} web', 'helm status {{p}}']) await expect(read(text, { p: text.includes('status') ? '--help' : 'values' }), text).rejects.toThrow(InterpolationError);
      expect((await read('helm status {{p}}', { p: 'web' })).steps[0]!.argv).toEqual(['status', 'web']);
      for (const [text, why] of [['helm secrets x', /no command "secrets"/], ['helm list --bogus', /no flag/], ['helm lint chart', /folder/], ['grep x | grep y', /kubectl or helm/],
        [`kubectl get pods | ${path.join(bin, 'helm').replaceAll('\\', '\\\\')} list`, /just "helm"/]] as const) await expect((async () => read(text))(), text).rejects.toThrow(why);
    });

    it('asks what Helm asks', async () => {
      const said = async (text: string, assistant?: boolean) => weigh(await read(text), { plugins: [] }, process.platform, assistant);
      expect((await said('helm list -A')).decision).toBe('allow');
      expect(await said('helm uninstall web')).toMatchObject({ decision: 'confirm', reason: expect.stringMatching(/helm uninstall/) });
      expect((await said('helm list --kube-token=x')).decision).toBe('reject');
      expect(await said('helm get values web | grep pass')).toMatchObject({ decision: 'confirm', touchesSecrets: { stdout: true } });
      expect((await said('helm template web x/y | kubectl diff -f -')).decision).toBe('allow');
      // What is in the release goes into the comparison, which hides Secrets itself, and nowhere else.
      expect(await said('helm get manifest web -n shop | kubectl diff -n shop -f -')).toMatchObject({ decision: 'allow', touchesSecrets: { stdout: false } });
      for (const text of ['helm get manifest web', 'helm get manifest web | grep x | kubectl diff -f -', 'helm get values web | kubectl diff -f -', 'helm get manifest web | kubectl diff -f ~/x.yaml',
        'helm get manifest web | kubectl apply -f -', 'helm get manifest web | kubectl get -o yaml -f -']) expect([text, (await said(text)).decision]).toEqual([text, 'confirm']);
      expect((await said('helm template web ~/chart')).decision).toBe('allow');
      expect((await said('helm template web ~/chart', true)).decision).toBe('confirm');
    });

    it('is approved as Helm, and stored without what was typed', async () => {
      expect(approvalWords(await read('helm list -A'))).toEqual(['helm', 'list', '-A']);
      expect(pipelineText(await read('helm upgrade web x/y --set p=hunter2 | grep x'), true)).toBe("helm upgrade web x/y --set 'p=[redacted]' | grep x");
      expect(pipelineText(await read('helm upgrade web x/y --set p=hunter2'))).toBe('helm upgrade web x/y --set p=hunter2');
      expect(storableLine('helm install web x/y --set p=hunter2 -n shop')).toBe("helm install web x/y --set 'p=[redacted]' -n shop");
      // A chart is found again by its path, however long that is.
      const long = '/private/tmp/work-501/3b675dfe-f56d-498a-9cc8-36be793e200e/charts/shop';
      for (const chart of [long, `${os.homedir().replaceAll('\\', '/')}/charts/shop`]) expect(storableLine(`helm install web ${chart} -f ${chart}/a.yaml`)).toBe(`helm install web ${chart} -f ${chart}/a.yaml`);
    });
  });

  describe('running', () => {
    const js = (code: string) => ({ name: 'node', file: NODE, argv: ['-e', code] });
    /** The first `kubectl` is node as well, told what to be. */
    const kube = (code: string) => ({ name: 'kubectl', argv: ['-e', code] });
    const UPPER = js("process.stdin.on('data', (d) => process.stdout.write(String(d).toUpperCase()))");
    async function run(p: Pipeline, text?: string) {
      const child = await startPipeline(p, { kubectl: NODE, argvs: p.steps.map((s) => s.argv), env: { ...process.env }, cwd: dir, ...(text !== undefined && { text }) });
      const got = { stdout: '', stderr: '' };
      for (const which of ['stdout', 'stderr'] as const) child[which]!.setEncoding('utf8').on('data', (d: string) => { got[which] += d; });
      await new Promise((resolve) => { child.once('close', resolve); });
      return { ...got, exit: child.exitCode, signal: child.signalCode, wrote: child.wrote(), source: child.source(), ran: child.ran() };
    }

    it('sends what one writes to the next, and keeps what kubectl said', async () => {
      const r = await run({ steps: [kube("console.log('web-1'); console.error('note')"), UPPER] });
      expect(r).toMatchObject({ stdout: 'WEB-1\n', stderr: 'note\n', exit: 0, source: 'web-1\n', ran: [{ exitCode: 0 }, { exitCode: 0 }] });
    });

    it('sends the text it was given, or a file, to the first one', async () => {
      const cat = kube('process.stdin.pipe(process.stdout)');
      expect(await run({ steps: [cat] }, 'a: 1\n')).toMatchObject({ stdout: 'a: 1\n', exit: 0 });
      expect(await run({ steps: [cat, UPPER], input: path.join(dir, 'there.txt') })).toMatchObject({ stdout: 'OLD\n' });
    });

    it('puts errors with the output, or nowhere', async () => {
      const both = "console.log('out'); console.error('err')";
      expect((await run({ steps: [{ ...kube(both), errors: 'joined' }, UPPER] })).stdout.split('\n').sort()).toEqual(['', 'ERR', 'OUT']);
      expect(await run({ steps: [{ ...kube(both), errors: 'dropped' }] })).toMatchObject({ stdout: 'out\n', stderr: '' });
    });

    it('says that kubectl failed, whatever came after it', async () => {
      expect(await run({ steps: [kube("console.error('no'); process.exitCode = 3"), UPPER] })).toMatchObject({ exit: 3, stderr: 'no\n' });
      expect(await run({ steps: [kube("console.log('a')"), js('process.exitCode = 1; process.stdin.resume()')] })).toMatchObject({ exit: 1 });
    });

    it('ends when a later one has had enough, and that is not a failure', async () => {
      const first = js("process.stdin.once('data', (d) => { console.log(String(d).split('\\n')[0]); process.exit(0); })");
      const endless = "setInterval(() => console.log('line'), 5)";
      expect(await run({ steps: [kube(endless), first] })).toMatchObject({ stdout: 'line\n', exit: 0, signal: null });
    }, 10_000);

    it('writes the file: over the old one, after it, or not at all when kubectl had nothing to say but an error', async () => {
      const file = path.join(dir, 'out.txt');
      const to = (code: string, append = false, exists = true) => run({ steps: [kube(code)], output: { path: file, append, exists } });
      expect(await to("console.log('one')", false, false)).toMatchObject({ stdout: '', exit: 0, wrote: 4 });
      expect(await fs.readFile(file, 'utf8')).toBe('one\n');
      await to("console.log('two')", true);
      expect(await fs.readFile(file, 'utf8')).toBe('one\ntwo\n');
      expect(await to("console.error('no'); process.exitCode = 1")).toMatchObject({ exit: 1 });
      expect(await fs.readFile(file, 'utf8')).toBe('one\ntwo\n');
      await to('');
      expect(await fs.readFile(file, 'utf8')).toBe('');
      // It was not there when it was approved.
      expect(await to("console.log('three')", false, false)).toMatchObject({ exit: 1, stderr: expect.stringMatching(/out\.txt/) });
      expect(await fs.readFile(file, 'utf8')).toBe('');
      expect(await run({ steps: [kube("console.log('x')")], output: 'nowhere' })).toMatchObject({ stdout: '', exit: 0 });
    });

    it('starts the Helm it was given, with nothing of the settings around it', async () => {
      const code = "console.log(JSON.stringify([process.env.HELM_NO_PLUGINS, process.env.HELM_KUBETOKEN ?? null, process.cwd()])); process.exitCode = 4";
      const child = await startPipeline({ steps: [{ name: 'helm', argv: ['-e', code] }, UPPER] }, {
        kubectl: path.join(dir, 'not-this-one'), helm: NODE, argvs: [['-e', code], UPPER.argv], env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, cwd: dir,
      });
      child.stdout!.resume();
      child.stderr!.resume();
      await new Promise((resolve) => { child.once('close', resolve); });
      expect([child.exitCode, JSON.parse(child.source()!)]).toEqual([4, ['1', null, dir]]);
    });

    it('starts kubectl last, so that nothing has happened when another program does not start', async () => {
      const mark = path.join(dir, 'mark');
      const steps = [kube(`require('node:fs').writeFileSync(${JSON.stringify(mark)}, '')`), { name: 'gone', file: path.join(dir, 'gone'), argv: [] }];
      await expect(run({ steps })).rejects.toThrow(/could not run .*gone/);
      await expect(fs.stat(mark)).rejects.toThrow();
    });
  });
});
