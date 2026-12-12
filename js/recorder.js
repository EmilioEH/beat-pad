/**
 * One-button loop recorder.
 *
 *   tap 🎤  →  waiting  →  count-in bar  →  record one bar  →  done
 *
 * Always quantized, always exactly one loop long, stops itself. There is
 * nothing for a child to get wrong and no second button to find.
 *
 * Hits are stamped with the audio clock and mapped to steps through the
 * sequencer's loop anchor, so what you hear is what lands on the grid.
 * How hard the pad was hit is kept too — a recorded bar should breathe
 * the way it was played, not arrive flattened to full volume.
 */
class Recorder {
  constructor(sequencer) {
    this.seq = sequencer;
    this.state = 'idle';   // idle | waiting | countin | recording
    this._hits = [];
    this.onState = null;   // (state, added) — added only on the final commit
  }

  get active() {
    return this.state !== 'idle';
  }

  /**
   * @param {boolean} freshStart true when playback was just started for this
   *        recording, which makes the first bar the count-in.
   */
  arm(freshStart) {
    if (this.active) return;
    this._hits = [];
    this._setState(freshStart ? 'countin' : 'waiting');
  }

  cancel() {
    if (!this.active) return;
    this._hits = [];
    this._setState('idle');
  }

  hit(voice, vel = 1) {
    if (this.state !== 'countin' && this.state !== 'recording') return;
    this._hits.push({ voice, vel, time: this.seq.ctx.currentTime - this._latency() });
  }

  /**
   * How far behind the audio clock the speaker is. A child plays along to
   * what they *hear*, which is the scheduled time plus this — often 50-150 ms
   * on Android — so uncorrected, every hit is stamped late and a tight beat
   * quantizes a step behind where it was played.
   */
  _latency() {
    const ctx = this.seq.ctx;
    const l = (Number(ctx.baseLatency) || 0) + (Number(ctx.outputLatency) || 0);
    return Math.max(0, Math.min(0.3, l));
  }

  /** Called by the sequencer every time the pattern wraps to step 0. */
  loopBoundary() {
    if (this.state === 'waiting') {
      this._setState('countin');
      return;
    }
    if (this.state === 'countin') {
      // Keep hits landing just before the downbeat — they belong to step 0.
      // Measured from the downbeat itself, not from when the screen got
      // round to noticing it.
      const cutoff = this.seq.loopStart - this.seq.stepDuration() / 2;
      this._hits = this._hits.filter(h => h.time >= cutoff);
      this._setState('recording');
      return;
    }
    if (this.state === 'recording') {
      const added = this._commit();
      this.state = 'idle';
      this.onState?.('done', added);
      this.onState?.('idle', []);
    }
  }

  _commit() {
    const best = new Map();   // voice:step -> loudest hit that landed there
    for (const h of this._hits) {
      const step = this.seq.stepForTime(h.time);
      const key = h.voice + ':' + step;
      const prev = best.get(key);
      if (!prev || h.vel > prev.vel) best.set(key, { voice: h.voice, step, vel: h.vel });
    }

    const added = [];
    for (const h of best.values()) {
      this.seq.setStep(h.voice, h.step, h.vel);
      added.push(h);
    }
    this._hits = [];
    return added;
  }

  _setState(s) {
    this.state = s;
    this.onState?.(s, []);
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Recorder };
}
