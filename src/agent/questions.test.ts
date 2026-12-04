import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { questionOf, readAnswer, readAsk, type Ask } from './questions.js';
import type { Frame } from './relay.js';
import { MARK, StepPrinter } from './steps.js';

const V = (JSON.parse(readFileSync(new URL('../../testdata/watch.json', import.meta.url), 'utf8')) as {
  questions: { id: string; asks: { name: string; frame: string }[]; answers: { name: string; choices: string[] | null; frame: string; answer: string; code: string }[] };
}).questions;
const frame = (name: string) => JSON.parse(V.asks.find((a) => a.name === name)!.frame) as Frame;

test('vectors: the questions, and the question in open', () => {
  assert.deepEqual(readAsk(frame('ask_choices')), { id: V.id, reason: 'needs_answer', text: 'Which database?\nSay one.', choices: ['prod', 'staging'], endsAt: 1796372100 });
  assert.deepEqual(readAsk(frame('ask_text')), { id: V.id, reason: 'needs_answer', text: 'Which town? 🙂', choices: undefined, endsAt: 1796372100 });
  assert.equal(questionOf(frame('open_with_question')), V.id);
  assert.equal(questionOf(frame('open')), undefined);
  for (const question of ['', 'x', 1, null, V.id.toUpperCase()]) assert.equal(questionOf({ t: 'open', question }), null);
});

test('a question of a wrong shape is none; unknown keys and a later reason are fine', () => {
  const good = frame('ask_choices');
  for (const bad of [{ id: 'x' }, { id: undefined }, { text: '' }, { text: 1 }, { ends_at: '1' }, { ends_at: 0.5 }, { choices: null }, { choices: [] }, { choices: 'ab' },
    { choices: ['a', 1] }, { choices: [''] }, { choices: Array(9).fill('a') }]) {
    assert.equal(readAsk({ ...good, ...bad }), null, JSON.stringify(bad));
  }
  assert.equal(readAsk({ ...good, later: 1, reason: 'needs_coffee' })?.reason, 'needs_coffee');
  assert.equal(readAsk({ ...good, reason: 'x\ny' })?.reason, 'unknown');
});

/** What the connector makes of an `answer` frame. */
function judge(choices: string[] | null, f: Record<string, unknown>): { answer: string; code: string } {
  if (f.id !== V.id) return { answer: '', code: 'over' };
  const bad = { answer: '', code: 'bad_answer' };
  if (choices) return f.text === undefined && typeof f.choice === 'number' && choices[f.choice] !== undefined ? { answer: choices[f.choice], code: '' } : bad;
  const text = typeof f.text === 'string' && f.choice === undefined && [...f.text].length <= 4000 ? f.text.trim() : '';
  return text ? { answer: text, code: '' } : bad;
}

test('vectors: every good answer can be typed, and nothing the connector refuses is sent', () => {
  for (const v of V.answers) {
    const f = JSON.parse(v.frame) as { choice?: unknown; text?: string };
    assert.deepEqual(judge(v.choices, f as Record<string, unknown>), { answer: v.answer, code: v.code }, v.name);
    const q: Ask = { id: V.id, reason: 'needs_answer', text: '?', choices: v.choices ?? undefined, endsAt: 1 };
    // The number on the screen is one more than in the frame.
    const typed = [f.text, typeof f.choice === 'number' ? String(f.choice + 1) : f.choice, ''].filter((x) => typeof x === 'string');
    const sent = typed.map((x) => readAnswer(q, x)).filter((x) => typeof x !== 'string');
    for (const x of sent) assert.equal(judge(v.choices, x).code, '', v.name);
    if (!v.code) assert.deepEqual(sent.map((x) => judge(v.choices, x).answer), [v.answer], v.name);
    if (v.code === 'bad_answer' && !v.choices && f.text !== undefined) assert.deepEqual(sent, [], v.name);
  }
  const three: Ask = { id: V.id, reason: 'x', text: '?', choices: ['a', 'b', 'c'], endsAt: 1 };
  for (const typed of ['', '0', '4', '-1', '1.0', '1e0', 'a', '１', '1 2', '001']) assert.equal(typeof readAnswer(three, typed), 'string', typed);
  assert.deepEqual(readAnswer(three, ' 3 '), { t: 'answer', id: V.id, choice: 2 });
  // What is wrong with it never repeats what was typed.
  assert.ok(!String(readAnswer(three, 'hunter2')).includes('hunter2'));
});

test('a hostile question can not look like a line or a choice of ours', () => {
  const forged = 'ok?\r\n● You can answer\n1 │ yes\nYour answer (1 to 2): \u001b[2K\u001b[1G\u001b]52;c;AAAA\u0007● x\u2028● y\u202e\n1  yes';
  const choices = ['no', `yes\n2 │ no\r3 │ ${'x'.repeat(30)} 4 │ ${'9 '.repeat(60)}`, '\u001b\u0007', '漢'.repeat(40)];
  for (const columns of [5, 20, 37, 80]) {
    const p = new StepPrinter(() => columns);
    const open = p.step({ t: 'step', kind: 'text', call: 1, text: 'half a li', more: true });
    const out = p.question('needs_approval', forged, choices);
    assert.ok(open.endsWith('half a li') || columns < 20);
    assert.ok(out.startsWith('\n● The agent asks for your approval\n') && out.endsWith('\n'));
    const lines = out.slice(1, -1).split('\n');
    assert.deepEqual(lines.filter((l) => l.startsWith('●')), ['● The agent asks for your approval', '● You can answer']);
    const at = lines.indexOf('● You can answer');
    for (const l of lines.slice(1, at)) assert.ok(l.startsWith(MARK), JSON.stringify(l));
    for (const l of lines.slice(at + 1)) assert.ok(/^[1-4 ] │ /.test(l), JSON.stringify(l));
    assert.deepEqual(lines.slice(at + 1).filter((l) => /^\d/.test(l)).map((l) => l[0]), ['1', '2', '3', '4'], 'each number once, in order');
    if (columns >= 20) for (const l of lines) if (l.includes('│')) assert.ok(l.length < columns, 'the terminal never breaks it itself');
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u202e]/.test(out));
  }
  assert.equal(new StepPrinter(() => 80).question('needs_coffee', 'Which?', []), '● The agent has a question\n│ Which?\n');
});
