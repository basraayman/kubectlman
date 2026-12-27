/** The tests on a command, and what they said. */

import { api } from './api.js';
import { $, banner, clear, el } from './dom.js';
import { state } from './state.js';
import { renderTabs } from './tabs.js';
import { testCount } from './words.js';

/** What a test can be about, and what it can say about each: `TEST_KINDS` in the engine's tests.ts. */
let testKinds = {};
export async function loadTestKinds() {
  const r = await api('GET', '/v1/test-kinds');
  if (r.status === 200) testKinds = r.body;
  paintTests();
}

/** As they are sent and saved: only what each one uses, in one order, so that two can be compared. */
export const testsIn = (tests) => (tests || []).map(({ of, path, op, value }) => ({
  of, ...(of === 'json' && { path: path || '' }), op, ...(!op.endsWith('exist') && op !== 'exists' && { value: value || '' }),
}));
/** Whether it is one that takes a value along for the next command, under the name that is its own `value`. */
export const setsVariable = (test) => test.op === 'set as';
export const sameTests = (a, b) => JSON.stringify(testsIn(a)) === JSON.stringify(testsIn(b));

export function addTests(body, res) {
  res.tested = testsIn(res.tab.tests);
  if (res.tested.length > 0) body.tests = res.tested;
}

$('addTest').addEventListener('click', () => {
  state.tab.tests.push({ of: 'output', op: 'contains', value: '' });
  paintTests();
  renderTabs();
  $('testList').querySelectorAll('.t-of')[state.tab.tests.length - 1].focus();
});

/** The rows, from the tab. Only when the rows themselves change: it takes the cursor out of the one being typed in. */
export function paintTests() {
  const box = $('testList');
  clear(box);
  if (Object.keys(testKinds).length === 0) return;
  for (const test of state.tab.tests) box.append(testRow(test));
  paintTestAnswers();
}

function testRow(test) {
  const row = el('div', 'testrow');
  const changed = () => { paintTestAnswers(); renderTabs(); };
  const pick = (cls, label, options, value, then) => {
    const select = el('select', 'pill ' + cls);
    select.setAttribute('aria-label', label);
    for (const [v, text] of options) select.append(new Option(text, v));
    select.value = value;
    select.addEventListener('change', () => { then(select.value); paintTests(); changed(); });
    return select;
  };
  const field = (key, cls, label, placeholder) => {
    const input = el('input', 'fld ' + cls);
    Object.assign(input, { value: test[key] || '', placeholder, spellcheck: false, autocomplete: 'off' });
    input.setAttribute('aria-label', label);
    input.addEventListener('input', () => { test[key] = input.value; changed(); });
    return input;
  };
  const { ops } = testKinds[test.of];
  row.append(el('span', 'testmark'));
  row.append(pick('t-of', 'What to look at', Object.entries(testKinds).map(([k, v]) => [k, v.label]), test.of, (of) => {
    test.of = of;
    if (!testKinds[of].ops.includes(test.op)) test.op = testKinds[of].ops[0];
  }));
  if (test.of === 'json') row.append(field('path', 't-path', 'Path of the value', '.status.phase'));
  row.append(pick('t-op', 'How to compare it', ops.map((o) => [o, o]), test.op, (op) => { test.op = op; }));
  if (setsVariable(test)) row.append(field('value', 't-value', 'Name of the variable', 'pod'));
  else if (testsIn([test])[0].value !== undefined) row.append(field('value', 't-value', 'What to compare it with', test.op.startsWith('is') ? 'nothing' : ''));
  const remove = el('button', 'icon t-remove', '×');
  remove.title = 'Remove this test';
  remove.setAttribute('aria-label', 'Remove this test');
  remove.addEventListener('click', () => {
    state.tab.tests.splice(state.tab.tests.indexOf(test), 1);
    paintTests();
    renderTabs();
  });
  row.append(remove, el('div', 'why'));
  return row;
}

/** What the last run says about each row. A row that has changed since has no answer yet. */
export function paintTestAnswers() {
  const { tab } = state;
  const box = $('testList');
  const { tests, tested, note } = tab.result || { tests: null, tested: [], note: null };
  const answers = tests || [];
  const kept = (tab.result && tab.result.receipt && tab.result.receipt.kept) || {};
  for (const old of box.querySelectorAll('.testres')) old.remove();
  box.querySelectorAll('.testrow').forEach((row, i) => {
    const asked = i < tested.length && sameTests([tested[i]], [tab.tests[i]]);
    const name = setsVariable(tab.tests[i]) ? tab.tests[i].value.replace(/[{}\s]/g, '') : '';
    answerOn(row, asked ? answers[i] : undefined, kept[name] ? '{{' + name + '}} is now ' + kept[name] : '');
  });
  // The rest: the exit code nobody wrote a test for, or all of them on a run out of History.
  for (const answer of answers.slice(tested.length)) {
    const line = el('div', 'testres');
    line.append(el('span', 'testmark'), el('span', null, answer.name), el('div', 'why'));
    answerOn(line, answer);
    box.append(line);
  }
  const unfinished = tab.result && tab.pane === 'tests' && !tests && !tab.result.running && note;
  $('testNote').hidden = !unfinished;
  if (unfinished) banner($('testNote'), ...note);
  const label = document.querySelector('[data-tab="tests"]');
  const count = tests && testCount({ tests });
  label.textContent = 'Tests' + (count ? ' ' + count.passed + '/' + (count.passed + count.failed) : tab.tests.length ? ' ' + tab.tests.length : '');
  label.classList.toggle('failed', Boolean(count && count.failed > 0));
}

/** `found` is what there is to say about one that passed. */
function answerOn(row, answer, found = '') {
  const mark = row.querySelector('.testmark');
  mark.className = 'testmark' + (answer ? (answer.ok ? ' hist-ok' : ' hist-bad') : '');
  mark.textContent = answer ? (answer.ok ? '●' : '✕') : '';
  mark.title = answer ? (answer.ok ? 'passed' : 'failed') : '';
  const why = row.querySelector('.why');
  why.textContent = !answer ? '' : answer.ok ? found : answer.why;
  why.classList.toggle('plain', Boolean(answer && answer.ok));
  why.hidden = why.textContent === '';
}
