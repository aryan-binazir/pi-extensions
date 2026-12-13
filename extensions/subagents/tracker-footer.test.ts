import assert from 'node:assert/strict';
import test from 'node:test';
import { visibleWidth } from '@earendil-works/pi-tui';
import { trackerFooter } from './tracker-footer.ts';

test('reported Running/Status markdown is plain and never ends in an empty label', () => {
  assert.equal(trackerFooter('- **Running:** id abc - **Status:**'), 'Running: id abc');
  assert.equal(trackerFooter('- **Running:** id abc\n- **Status:** tests pending'), 'Running: id abc · Status: tests pending');
  assert.equal(trackerFooter('Tests pending · Status: checking logs', 24), 'Tests pending…');
});

test('long reports truncate at words with an explicit ellipsis', () => {
  assert.equal(trackerFooter('Tests are running with output pending', 22), 'Tests are running…');
  assert.equal(trackerFooter('x'.repeat(200)), `${'x'.repeat(99)}…`);
  for (const width of [0, 1, 5, 20, 80, 100, 160]) {
    const value = trackerFooter('界界 tests pending '.repeat(100), width);
    assert.ok(visibleWidth(value ?? '') <= Math.min(width, 100));
  }
});

test('multiline markdown becomes a plain footer preview', () => {
  assert.equal(trackerFooter('# Summary\n- **Tests** pending\n> See [logs](https://example.com)\n```\n`build` output\n```'), 'Summary · Tests pending · See logs · build output');
});

test('empty or formatting-only reports do not invent a status', () => {
  for (const report of ['', ' \n\t', '**', '- **Status:**', '\x00']) assert.equal(trackerFooter(report), undefined);
});

test('tracker footer renders reports through the terminal text policy', () => {
  assert.equal(trackerFooter('Tests\u202e\ud800pending'), 'Tests \uFFFDpending');
});

test('a first word wider than the footer is cut to the width instead of vanishing', () => {
  assert.equal(trackerFooter('/home/ar/repos/pi-extensions/extensions/subagents/workflow-journal.ts is being edited by task 1', 40), '/home/ar/repos/pi-extensions/extensions…');
  assert.equal(trackerFooter('漢字かな交じりの長い文章でスペースがありませんがサブエージェントは正常に進行中です', 12), '漢字かな交…');
  assert.equal(trackerFooter('Status: /home/ar/repos/pi-extensions/extensions/subagents', 20), 'Status: /home/ar/re…');
  assert.equal(trackerFooter('abcdef', 1), '…');
  for (const report of ['x'.repeat(200), '界'.repeat(200), 'a\u0301'.repeat(300), '[['.repeat(1000)]) for (const width of [1, 2, 3, 10, 40, 100, 500]) {
    const value = trackerFooter(report, width)!;
    assert.ok(visibleWidth(value) <= Math.min(width, 100) && !/[\x00-\x1f\x7f-\x9f]/.test(value), JSON.stringify(value));
    assert.ok(width < 3 || value.length > 1, `width ${width} keeps some text`);
  }
});
