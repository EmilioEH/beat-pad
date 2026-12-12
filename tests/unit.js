/* Plain-node unit checks — no browser needed.
 *
 *   node tests/unit.js
 *
 * Covers the clock and lifecycle logic that tests/run.js can't easily
 * provoke in a real browser: a stalled main thread, a hidden page, a tempo
 * change mid-loop, speaker latency, and taking back scheduled hits on stop.
 * The AudioContext is a small fake whose clock the test moves by hand.
 */

const assert = require('assert');
const path = require('path');
const JS = path.join(__dirname, '..', 'js');

// The app's scripts are plain browser globals; expose them the same way.
Object.assign(global, require(path.join(JS, 'packs.js')));
global.setInterval = () => 1;
global.clearInterval = () => {};
global.requestAnimationFrame = () => 1;
global.cancelAnimationFrame = () => {};

const { Sequencer } = require(path.join(JS, 'sequencer.js'));
const { Recorder } = require(path.join(JS, 'recorder.js'));
const { AudioEngine } = require(path.join(JS, 'audio-engine.js'));

/* ── a fake AudioContext, just enough for the engine ─────────── */

function param(v = 0) {
  return {
    value: v,
    setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {},
  };
}

class FakeNode {
  constructor(kind) {
    this.kind = kind;
    this.gain = param(1); this.frequency = param(440); this.Q = param(1);
    this.pan = param(0); this.playbackRate = param(1);
    this.threshold = param(); this.knee = param(); this.ratio = param();
    this.attack = param(); this.release = param();
    this.startedAt = null; this.stoppedAt = null; this.disconnected = false;
  }
  connect(n) { return n; }
  disconnect() { this.disconnected = true; }
  start(t) { this.startedAt = t; }
  stop(t) { this.stoppedAt = t; }
}

function fakeCtx() {
  const sources = [];
  const node = kind => new FakeNode(kind);
  const src = kind => { const n = node(kind); sources.push(n); return n; };
  return {
    currentTime: 0,
    sampleRate: 8000,
    state: 'running',
    destination: node('dest'),
    sources,
    createGain: () => node('gain'),
    createBiquadFilter: () => node('filter'),
    createWaveShaper: () => node('shaper'),
    createStereoPanner: () => node('pan'),
    createConvolver: () => node('verb'),
    createDynamicsCompressor: () => node('comp'),
    createOscillator: () => src('osc'),
    createBufferSource: () => src('buffer'),
    createBuffer: (ch, len, sr) => ({
      duration: len / sr, sampleRate: sr, length: len,
      getChannelData: () => new Float32Array(len),
    }),
  };
}

/* ── checks ───────────────────────────────────────────────────── */

const checks = [];
const check = (name, fn) => checks.push({ name, fn });

check('a stalled main thread skips missed steps instead of firing them in a burst', () => {
  const ctx = { currentTime: 0 };
  const seq = new Sequencer(ctx, ['kick'], 16);
  seq.pattern.kick.fill(1);
  const late = [];
  seq.onNote = (v, t) => { if (t < ctx.currentTime - 0.08) late.push(t); };
  seq.play();
  ctx.currentTime = 2.0;            // two seconds with no timer tick
  seq._schedule();
  assert.strictEqual(late.length, 0, `${late.length} notes were scheduled in the past`);

  // ...and the grid stays in phase: the next step is still on a step boundary.
  const sd = seq.stepDuration();
  const offset = (seq._nextStepTime - seq.loopStart) / sd;
  assert.ok(Math.abs(offset - Math.round(offset)) < 1e-9, 'grid lost its phase');
  assert.ok(seq._nextStepTime >= ctx.currentTime - 0.08, 'scheduler is still behind');
});

check('a hidden page (no animation frames) does not pile up step-light events', () => {
  const ctx = { currentTime: 0 };
  const seq = new Sequencer(ctx, ['kick'], 16);
  seq.pattern.kick.fill(1);
  seq.play();
  for (let i = 0; i < 120; i++) { ctx.currentTime += 1; seq._schedule(); }
  assert.ok(seq._queue.length < 20, `${seq._queue.length} queued visual events`);
});

check('changing tempo mid-loop keeps recorded hits on the right step', () => {
  const ctx = { currentTime: 0 };
  const seq = new Sequencer(ctx, ['kick'], 16);
  seq.setBpm(96);
  seq.play();
  ctx.currentTime = 0.5;
  seq._schedule();
  seq.setBpm(130);                   // e.g. switching packs mid-loop
  const next = seq._nextStepTime;
  assert.strictEqual(seq.stepForTime(next), seq.currentStep);
});

check('recorded hits are corrected for speaker latency', () => {
  const ctx = { currentTime: 0, baseLatency: 0.01, outputLatency: 0.11 };
  const seq = new Sequencer(ctx, ['kick'], 16);
  seq.setBpm(120);                   // 125 ms steps; 120 ms latency ≈ one step
  seq.play();
  const rec = new Recorder(seq);
  rec.arm(false);
  rec.state = 'recording';
  const sd = seq.stepDuration();
  // The child hits exactly when they *hear* step 4.
  ctx.currentTime = seq.loopStart + 4 * sd + 0.12;
  rec.hit('kick', 1);
  const added = rec._commit();
  assert.deepStrictEqual(added.map(h => h.step), [4]);
});

check('count-in keeps a hit played just before the downbeat', () => {
  const ctx = { currentTime: 0 };
  const seq = new Sequencer(ctx, ['kick'], 16);
  seq.play();
  const rec = new Recorder(seq);
  rec.arm(true);                      // countin
  const sd = seq.stepDuration();
  const downbeat = seq.loopStart + 16 * sd;
  ctx.currentTime = downbeat - sd * 0.3;
  rec.hit('kick', 1);
  // The loop wrap is noticed a frame or two late.
  ctx.currentTime = downbeat;
  seq._schedule();
  ctx.currentTime = downbeat + 0.03;
  rec.loopBoundary();
  assert.strictEqual(rec.state, 'recording');
  assert.strictEqual(rec._hits.length, 1);
});

check('stopping takes back hits that were scheduled but not yet heard', () => {
  const ctx = fakeCtx();
  const engine = new AudioEngine();
  engine.init(ctx);
  engine.setPack('boom');

  ctx.currentTime = 1.0;
  engine.play('kick', 0.99, 1);      // already sounding
  const ringing = ctx.sources.slice();
  engine.play('snare', 1.08, 1);     // booked ahead by the sequencer
  const ahead = ctx.sources.filter(s => !ringing.includes(s));
  engine.play('chh', undefined, 1);  // a live tap
  const live = ctx.sources.filter(s => !ringing.includes(s) && !ahead.includes(s));

  ctx.currentTime = 1.02;
  engine.cancelScheduled();

  assert.ok(ahead.length > 0);
  assert.ok(ahead.every(s => s.stoppedAt === 0), 'a future hit was not cancelled');
  // Noise layers end via start(when, offset, duration) and never call stop().
  assert.ok(ringing.every(s => s.stoppedAt !== 0), 'a sounding hit was cut off');
  assert.ok(live.every(s => s.stoppedAt !== 0), 'a live tap was cut off');
});

check('unlock never rejects, even when resume() does', async () => {
  const engine = new AudioEngine();
  engine.ctx = { state: 'suspended', resume: () => Promise.reject(new Error('no gesture')) };
  await engine.unlock();
});

/* ── run ──────────────────────────────────────────────────────── */

(async () => {
  let failed = 0;
  console.log('');
  for (const c of checks) {
    try {
      await c.fn();
      console.log(`\x1b[32m  PASS\x1b[0m  ${c.name}`);
    } catch (e) {
      failed++;
      console.log(`\x1b[31m  FAIL\x1b[0m  ${c.name}`);
      console.log(`        \x1b[2m${e.message}\x1b[0m`);
    }
  }
  console.log('');
  console.log(failed ? `\x1b[31m${failed} of ${checks.length} checks failed\x1b[0m`
                     : `\x1b[32mall ${checks.length} checks passed\x1b[0m`);
  process.exit(failed ? 1 : 0);
})();
