import { describe, expect, it } from 'vitest';
import { checkResult, parseTests, type Test } from '../src/tests.js';

const DEPLOY = JSON.stringify({
  metadata: { name: 'web', annotations: { 'app.kubernetes.io/part-of': 'shop' } },
  spec: { replicas: 3, paused: false },
  status: { readyReplicas: 2, conditions: [{ type: 'Available', status: 'True' }, { type: 'Progressing', status: 'False' }] },
});
const ran = (over: Record<string, unknown> = {}) =>
  ({ exitCode: 0, durationMs: 1200, stdout: 'web-1   1/1   Running\n', stderr: '', redaction: { stdout: { redacted: [] }, stderr: { redacted: [] } }, ...over });
/** One check against one result: true, or why not. */
const says = (test: Test, over?: Record<string, unknown>): true | string => {
  const [r] = checkResult([test], ran(over)).tests;
  return r!.ok ? true : r!.why!;
};
const json = (path: string, op: Test['op'], value?: string): true | string =>
  says({ of: 'json', path, op, ...(value !== undefined && { value }) }, { stdout: DEPLOY });

describe('checking a result', () => {
  it('reads the exit code and the time it took', () => {
    expect(says({ of: 'exit', op: 'is', value: '0' })).toBe(true);
    expect(says({ of: 'exit', op: 'is', value: '0' }, { exitCode: 1 })).toBe('it is 1');
    expect(says({ of: 'exit', op: 'is not', value: '0' }, { exitCode: 1 })).toBe(true);
    expect(says({ of: 'exit', op: 'is', value: '0' }, { exitCode: null })).toBe('it did not finish');
    expect(says({ of: 'time', op: 'below', value: '2000' })).toBe(true);
    expect(says({ of: 'time', op: 'below', value: '1000' })).toBe('it is 1200');
  });

  it('reads the output and the errors', () => {
    expect(says({ of: 'output', op: 'contains', value: 'Running' })).toBe(true);
    expect(says({ of: 'output', op: 'contains', value: 'Pending' })).toBe('it is not in there');
    expect(says({ of: 'output', op: 'does not contain', value: 'Running' })).toBe('it is in there');
    expect(says({ of: 'output', op: 'matches', value: '^web-\\d\\s+1/1' })).toBe(true);
    expect(says({ of: 'errors', op: 'is', value: '' })).toBe(true);
    expect(says({ of: 'errors', op: 'is', value: '' }, { stderr: 'Warning: old\n' })).toBe('it is Warning: old');
  });

  it('looks inside JSON the way kubectl’s own jsonpath does', () => {
    expect(json('.spec.replicas', 'is', '3')).toBe(true);
    expect(json('{.spec.replicas}', 'is', '3')).toBe(true);
    expect(json('$.spec.paused', 'is', 'false')).toBe(true);
    expect(json('.status.readyReplicas', 'is', '3')).toBe('it is 2');
    expect(json('.status.conditions[0].type', 'is', 'Available')).toBe(true);
    expect(json('.status.conditions[-1].type', 'is', 'Progressing')).toBe(true);
    expect(json(".metadata.annotations['app.kubernetes.io/part-of']", 'is', 'shop')).toBe(true);
    expect(json('.metadata.annotations.app\\.kubernetes\\.io/part-of', 'is', 'shop')).toBe(true);
    expect(json('.status.readyReplicas', 'above', '1')).toBe(true);
    expect(json('.status.readyReplicas', 'below', '2')).toBe('it is 2');
    expect(json('.metadata.name', 'exists')).toBe(true);
    expect(json('.metadata.nope', 'exists')).toBe('there is nothing at .metadata.nope');
    expect(json('.metadata.nope', 'does not exist')).toBe(true);
    // Something an object inherits is not something the output says.
    expect(json('.constructor', 'does not exist')).toBe(true);
    expect(json('.metadata.name.length', 'does not exist')).toBe(true);
  });

  it('picks one out of a list by what is in it', () => {
    expect(json("{.status.conditions[?(@.type=='Progressing')].status}", 'is', 'False')).toBe(true);
    expect(json('.status.conditions[?(@.type == "Available")].status', 'is', 'True')).toBe(true);
    expect(json(".status.conditions[?(@.type=='Nope')].status", 'exists')).toBe("there is nothing at .status.conditions[?(@.type=='Nope')].status");
    expect(says({ of: 'json', path: '.ports[?(@.spec.port==443)].name', op: 'is', value: 'https' },
      { stdout: '{"ports":[{"name":"http","spec":{"port":80}},{"name":"https","spec":{"port":443}}]}' })).toBe(true);
  });

  it('wants every value a [*] finds to pass, and at least one to be there', () => {
    expect(json('.status.conditions[*].type', 'matches', 'ing$|able$')).toBe(true);
    expect(json('.status.conditions[*].status', 'is', 'True')).toBe('1 of 2 is not: False');
    expect(says({ of: 'json', path: '.items[*].status', op: 'is', value: 'x' }, { stdout: '{"items":[]}' })).toBe('there is nothing at .items[*].status');
  });

  it('reads YAML as well, and says what to do about a table', () => {
    expect(says({ of: 'json', path: '.spec.replicas', op: 'is', value: '3' }, { stdout: 'spec:\n  replicas: 3\n' })).toBe(true);
    expect(says({ of: 'json', path: '.spec.replicas', op: 'is', value: '3' })).toBe('the output is not JSON or YAML; add -o json to the command');
  });

  /** What was hidden from the history must not come out of a failed check either. */
  it('does not look at output that was hidden, or that was not kept', () => {
    const hidden = { stdout: '', redaction: { stdout: { redacted: [], withheld: 'secret' }, stderr: { redacted: [] } } };
    expect(says({ of: 'output', op: 'is', value: '' }, hidden)).toBe('this output is hidden, so it cannot be tested');
    expect(says({ of: 'json', path: '.a', op: 'does not exist' }, hidden)).toBe('this output is hidden, so it cannot be tested');
    expect(says({ of: 'exit', op: 'is', value: '0' }, hidden)).toBe(true);
    const bare = { stdout: '', redaction: { stdout: { redacted: [], withheld: 'bare-values' }, stderr: { redacted: [] } } };
    expect(says({ of: 'output', op: 'is', value: 'web-1' }, bare)).toBe('this output is hidden, so it cannot be tested. Use -o json, and a JSON value');
    expect(says({ of: 'output', op: 'does not contain', value: 'x' }, { stream: { reason: 'completed' } })).toBe('live output is not kept, so it cannot be tested');
  });

  it('gives up on a pattern that would run for ever', () => {
    const at = Date.now();
    expect(says({ of: 'output', op: 'matches', value: '^(a+)+$' }, { stdout: `${'a'.repeat(40)}b` })).toBe('that pattern takes too long');
    expect(Date.now() - at).toBeLessThan(2000);
  });

  it('fills in variables, and names each check in words', () => {
    const [r] = checkResult([{ of: 'json', path: '.spec.replicas', op: 'is', value: '{{replicas}}' }], ran({ stdout: DEPLOY }), { replicas: '3' }).tests;
    expect(r).toEqual({ name: '.spec.replicas is 3', ok: true });
    const names = checkResult([
      { of: 'exit', op: 'is', value: '0' }, { of: 'time', op: 'below', value: '500' }, { of: 'errors', op: 'is', value: '' }, { of: 'json', path: '.a', op: 'exists' },
    ], ran()).tests.map((t) => t.name);
    expect(names).toEqual(['exit code is 0', 'time in ms is below 500', 'errors is empty', '.a exists']);
  });

  it('shortens what it quotes', () => {
    const why = says({ of: 'output', op: 'is', value: 'x' }, { stdout: 'y'.repeat(5000) });
    expect(String(why).length).toBeLessThan(200);
  });
});

describe('the exit code nobody asked about', () => {
  const names = (tests: Test[], over?: Record<string, unknown>) => checkResult(tests, ran(over)).tests.map((r) => [r.name, r.ok]);
  it('has to be 0 all the same, or a command that failed could pass', () => {
    expect(names([], { exitCode: 1 })).toEqual([['exit code is 0', false]]);
    expect(names([{ of: 'output', op: 'contains', value: 'web' }])).toEqual([['output contains web', true], ['exit code is 0', true]]);
  });

  it('is left alone when a check is about it: that a thing is gone is worth testing', () => {
    expect(names([{ of: 'exit', op: 'is', value: '1' }], { exitCode: 1 })).toEqual([['exit code is 1', true]]);
  });
});

describe('a value for the next command', () => {
  const keep = (test: Partial<Test>, stdout = DEPLOY, over: Record<string, unknown> = {}) =>
    checkResult([{ of: 'json', op: 'set as', value: 'x', ...test }], ran({ stdout, ...over }));

  it('is one value out of the JSON, or the whole output', () => {
    expect(keep({ path: '.metadata.name' })).toEqual({
      tests: [{ name: '.metadata.name set as {{x}}', ok: true }, { name: 'exit code is 0', ok: true }], kept: { x: 'web' },
    });
    expect(keep({ path: '.spec.replicas' }).kept).toEqual({ x: '3' });
    expect(keep({ path: '.spec.paused' }).kept).toEqual({ x: 'false' });
    expect(keep({ path: ".status.conditions[?(@.type=='Available')].status" }).kept).toEqual({ x: 'True' });
    expect(keep({ of: 'output' }, 'pod/web-1\n')).toMatchObject({ tests: [{ name: 'output set as {{x}}', ok: true }, {}], kept: { x: 'pod/web-1' } });
  });

  it.each<[Partial<Test>, string, string, object?]>([
    [{ path: '.metadata.nope' }, DEPLOY, 'there is nothing at .metadata.nope'],
    [{ path: '.status.conditions[*].type' }, DEPLOY, 'there are 2 values at .status.conditions[*].type, and a variable holds one'],
    [{ path: '.metadata' }, DEPLOY, 'there is more than one value in .metadata'],
    [{ path: '.a' }, '{"a":""}', 'it is empty'],
    [{ path: '.a' }, '{"a":"one\\ntwo"}', 'it is more than one line'],
    [{ path: '.a' }, JSON.stringify({ a: 'x'.repeat(5000) }), 'it is too long'],
    [{ path: '.a' }, '{"a":"postgres://web:[redacted]@db"}', 'it is hidden, and what is hidden is not kept'],
    [{ path: '.a' }, 'NAME    READY\nweb-1   1/1\n', 'the output is not JSON or YAML; add -o json to the command'],
    [{ of: 'output' }, 'NAME    READY\nweb-1   1/1\n', 'it is more than one line'],
    [{ of: 'output' }, '\n', 'it is empty'],
    [{ of: 'output' }, '', 'this output is hidden, so no variable is set from it', { redaction: { stdout: { redacted: [], withheld: 'secret' }, stderr: { redacted: [] } } }],
    [{ path: '.a' }, '', 'live output is not kept, so no variable is set from it', { stream: { reason: 'completed' } }],
    [{ of: 'output' }, 'pod/we', 'it did not finish', { exitCode: null }],
  ])('is not there for %j in %j: %s', (test, stdout, why, over) => {
    const { tests, kept } = keep(test, stdout, over as Record<string, unknown>);
    expect(tests[0]).toMatchObject({ ok: false, why });
    // The name has to be there without a value. Without the name, the last one or the environment's would be used.
    expect(kept).toEqual({ x: null });
  });

  it('is only talked about when something is to be kept', () => {
    expect(checkResult([{ of: 'output', op: 'contains', value: 'web' }], ran())).not.toHaveProperty('kept');
  });
});

describe('reading checks out of a file', () => {
  it('takes numbers and booleans as a person writes them', () => {
    expect(parseTests([{ of: 'exit', op: 'is', value: 0 }, { of: 'json', path: '.a', op: 'is', value: true }, { of: 'json', path: '.a', op: 'exists' }]))
      .toEqual({ value: [{ of: 'exit', op: 'is', value: '0' }, { of: 'json', path: '.a', op: 'is', value: 'true' }, { of: 'json', path: '.a', op: 'exists' }] });
    expect(parseTests([{ of: 'errors', op: 'is', value: '' }])).toEqual({ value: [{ of: 'errors', op: 'is', value: '' }] });
    expect(parseTests(undefined)).toEqual({ value: [] });
    expect(parseTests([{ of: 'json', path: '.a', op: 'set as', value: '{{ pod }}' }, { of: 'output', op: 'set as', value: 'node.name' }]))
      .toEqual({ value: [{ of: 'json', path: '.a', op: 'set as', value: 'pod' }, { of: 'output', op: 'set as', value: 'node.name' }] });
  });

  it.each([
    ['nope', 'tests must be a list'],
    [['x'], 'test 1 is not a mapping'],
    [[{ of: 'weather', op: 'is', value: '1' }], 'test 1 can be about exit, output, errors, json, time, not "weather"'],
    [[{ of: 'exit', op: 'contains', value: '1' }], 'test 1: exit can be is, is not, above, below, not "contains"'],
    [[{ of: 'exit', op: 'is' }], 'test 1 needs a value'],
    [[{ of: 'errors', op: 'set as', value: 'x' }], 'test 1: errors can be contains, does not contain, matches, is, is not, not "set as"'],
    ...[undefined, '', '1st', 'a b', 'it\'s', '{{x', '{{x}} {{y}}', '__proto__', 'x'.repeat(65)].map((value) =>
      [[{ of: 'output', op: 'set as', value }], 'test 1 needs a name for the variable, such as pod'] as [unknown, string]),
    [[{ of: 'output', op: 'contains', value: '' }], 'test 1 needs a value'],
    [[{ of: 'time', op: 'below', value: 'soon' }], 'test 1 needs a number'],
    [[{ of: 'json', op: 'is', value: '1' }], 'test 1 needs a path, such as .status.phase'],
    [[{ of: 'json', path: '.a[', op: 'is', value: '1' }], 'test 1: .a[ is not a path; write one such as .items[0].status.phase'],
    [[{ of: 'output', op: 'matches', value: '(' }], 'test 1: that is not a pattern: '],
    [Array.from({ length: 51 }, () => ({ of: 'exit', op: 'is', value: '0' })), 'a command can have up to 50 tests'],
  ])('refuses %j', (raw, why) => {
    const r = parseTests(raw);
    expect('error' in r ? r.error : r).toContain(why);
  });
});
