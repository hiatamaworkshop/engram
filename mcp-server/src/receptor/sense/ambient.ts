// ============================================================
// Receptor — AmbientEstimator (EMA-based dynamic thresholds)
// ============================================================
// Tracks per-axis behavioral baseline via Exponential Moving Average.
// effectiveThreshold = baseline + offset + fieldAdjustment
//
// All numeric constants loaded from emotion-profile.json via profile.ts.

import type { EmotionVector, EmotionAxis } from "../types.js";
import { profile } from "./profile.js";

// ---- Constants (from profile) ----

const CONF = profile.ambient;
const AXES: EmotionAxis[] = ["frustration", "seeking", "confidence", "fatigue", "flow"];

/**
 * The value the baseline tracks. seeking is signed (+ curiosity, − hunger) but
 * fires on its magnitude, so its baseline must be a magnitude too: a signed EMA
 * goes negative under sustained hunger and pulls the threshold down, not up.
 */
function level(axis: EmotionAxis, value: number): number {
  return axis === "seeking" ? Math.abs(value) : value;
}

// ---- AmbientEstimator ----

export class AmbientEstimator {
  private ema: Record<EmotionAxis, number>;
  private lastUpdateTs: number = 0;
  private silenced: boolean = true;

  /** Field adjustment per axis — writable by Meta neuron C */
  readonly fieldAdjustment: Record<EmotionAxis, number>;

  /** Per-axis offset above baseline */
  readonly offsets: Record<EmotionAxis, number>;

  constructor() {
    this.ema = {
      frustration: 0, seeking: 0,
      confidence: 0, fatigue: 0, flow: 0,
    };
    this.fieldAdjustment = {
      frustration: 0, seeking: 0,
      confidence: 0, fatigue: 0, flow: 0,
    };
    this.offsets = { ...CONF.offsets };
  }

  update(emotion: EmotionVector, nowMs: number = Date.now()): void {
    if (this.lastUpdateTs > 0 && (nowMs - this.lastUpdateTs) > CONF.silenceGateMs) {
      this.silenced = true;
    }

    if (this.silenced) {
      for (const axis of AXES) {
        this.ema[axis] = level(axis, emotion[axis]);
      }
      this.silenced = false;
      this.lastUpdateTs = nowMs;
      return;
    }

    // Seeded by applyPrior: the first event only starts the clock. Without
    // this the elapsed time would be "since 1970" and replace the seed.
    if (this.lastUpdateTs === 0) {
      this.lastUpdateTs = nowMs;
      return;
    }

    const dt = nowMs - this.lastUpdateTs;
    if (dt <= 0) return;

    const alpha = 1 - Math.exp(-dt / CONF.timeConstantMs);

    for (const axis of AXES) {
      const value = level(axis, emotion[axis]);
      if (axis !== "fatigue" && value < CONF.silenceFloor) continue;
      this.ema[axis] += alpha * (value - this.ema[axis]);
    }

    this.lastUpdateTs = nowMs;
  }

  effectiveThreshold(axis: EmotionAxis): number {
    const raw = this.ema[axis] + this.offsets[axis] + this.fieldAdjustment[axis];
    return Math.max(CONF.minThreshold, Math.min(CONF.maxThreshold, raw));
  }

  baseline(axis: EmotionAxis): number {
    return this.ema[axis];
  }

  /** The tracked baseline, or null when no event has reached this estimator. */
  observedBaseline(): Record<EmotionAxis, number> | null {
    return this.lastUpdateTs === 0 ? null : { ...this.ema };
  }

  get isSilenced(): boolean {
    return this.silenced;
  }

  reset(): void {
    this.silenced = true;
  }

  clear(): void {
    for (const axis of AXES) {
      this.ema[axis] = 0;
      this.fieldAdjustment[axis] = 0;
    }
    this.lastUpdateTs = 0;
    this.silenced = true;
  }

  /**
   * Apply prior persona data to seed initial state.
   * Called after clear() during watch start when a prior persona is available.
   * Sets EMA baselines and field adjustments from the persona's adapted thresholds.
   * A seeded baseline lasts until the next silence gap or heatmap shift.
   */
  applyPrior(
    emaSeeds: Partial<Record<EmotionAxis, number>>,
    fieldSeeds: Partial<Record<EmotionAxis, number>>,
  ): void {
    for (const axis of AXES) {
      if (emaSeeds[axis] !== undefined) {
        this.ema[axis] = level(axis, emaSeeds[axis]);
        // Leave silence, or the first update() overwrites the seed
        this.silenced = false;
        this.lastUpdateTs = 0;
      }
      if (fieldSeeds[axis] !== undefined) this.fieldAdjustment[axis] = fieldSeeds[axis];
    }
  }

  formatThresholds(): string {
    return AXES
      .map(a => `${a}: base=${this.ema[a].toFixed(2)} thr=${this.effectiveThreshold(a).toFixed(2)}`)
      .join("  ");
  }
}
