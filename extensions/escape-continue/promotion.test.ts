import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startPromotion, type Promotion } from './promotion.ts';

for (const streaming of [false, true]) {
  test(`cancelling before run start aborts the promoted run, early streaming=${streaming}`, async () => {
    const calls: string[] = [];
    let pending: Promotion;
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    startPromotion({
      queued: { steer: [], followUp: [{ role: 'user', content: 'Next', timestamp: 0 }] },
      clear() {}, restore() {}, capture() {},
      async abort() { calls.push('abort'); },
      streaming: () => streaming,
      async prompt(_message, _check, events) {
        events.started();
        pending.cancel();
        calls.push('run');
        events.runStarted();
      },
    }, {
      current: () => true, notify() {}, status() {},
      pending(promotion) { pending = promotion; },
      release() { release(); return true; },
    });
    await released;
    assert.deepEqual(calls, streaming ? ['abort', 'run', 'abort'] : ['run', 'abort']);
  });
}
