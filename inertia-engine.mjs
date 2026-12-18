/**
 * Pure physics, trajectory math, and state machine for Inertia.
 * Keeps trigger detection independent from commitTarget() and computes
 * C1-continuous deceleration curves that preserve the spectator's release velocity.
 */

export const DEFAULT_CONFIG = Object.freeze({
  channel: 'instagram',
  targetItemId: 'ig-10',
  shellMode: 'auto', // 'auto' | 'safari' | 'native'
  googleColumns: 2, // 1 | 2
  triggerType: 'swipe-count', // 'swipe-count' | 'scroll-top' | 'motion-flip' | 'corner-tap' | 'timed' | 'remote'
  swipeCount: 3,
  directionGuard: true,
  scrollFeel: 'standard', // 'snappy' | 'standard' | 'heavy'
  timedDelayMs: 4000,
  peekDot: false,
  theme: 'auto', // 'auto' | 'light' | 'dark'
  haptics: true,
});

export const SCROLL_PROFILES = Object.freeze({
  snappy: { tauMs: 250, minDurationMs: 280, maxDurationMs: 1450, preferredC: 2.65 },
  standard: { tauMs: 325, minDurationMs: 320, maxDurationMs: 1900, preferredC: 2.75 },
  heavy: { tauMs: 420, minDurationMs: 400, maxDurationMs: 2300, preferredC: 2.85 },
});

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Evaluates a cubic Hermite deceleration curve on u in [0, 1] with:
 *   s(0) = 0, s(1) = 1, s'(0) = c, s'(1) = 0
 * When c is in [1.5, 3.0], s'(u) >= 0 and s''(u) <= 0 on all of [0, 1],
 * guaranteeing strict monotonic deceleration with zero mid-flight acceleration.
 */
export function evaluateHermiteProgress(u, c) {
  const t = clamp(u, 0, 1);
  const a = c - 2;
  const b = 3 - 2 * c;
  return a * t * t * t + b * t * t + c * t;
}

export function evaluateHermiteVelocityFactor(u, c) {
  const t = clamp(u, 0, 1);
  const a = c - 2;
  const b = 3 - 2 * c;
  return 3 * a * t * t + 2 * b * t + c;
}

/**
 * Computes a physically causal trajectory from startY (moving at velocity px/ms)
 * to targetY (resting at 0 velocity).
 *
 * Returns:
 *   mode: 'hermite' | 'glide' | 'redirect'
 *   durationMs: total travel duration
 *   c: Hermite initial slope factor (when mode === 'hermite')
 *   startY, targetY, velocity
 */
export function computeForceTrajectory({
  startY,
  targetY,
  velocity,
  scrollFeel = 'standard',
  allowRedirect = true,
}) {
  const profile = SCROLL_PROFILES[scrollFeel] ?? SCROLL_PROFILES.standard;
  const delta = targetY - startY;
  const absDelta = Math.abs(delta);
  const absVel = Math.abs(velocity);

  if (absDelta < 0.75) {
    return {
      mode: 'glide',
      startY,
      targetY,
      velocity: 0,
      durationMs: 140,
      c: 3,
    };
  }

  const sameDirection = delta * velocity > 0;
  const minMeaningfulVel = 0.08; // px/ms (80 px/s)

  // If moving in the direction of the target with meaningful velocity,
  // try to find T in [minDuration, maxDuration] that keeps c in [1.55, 3.0]
  if (sameDirection && absVel >= minMeaningfulVel) {
    const tMinForC = (1.55 * absDelta) / absVel;
    const tMaxForC = (3.0 * absDelta) / absVel;
    const tPreferred = (profile.preferredC * absDelta) / absVel;

    // Check overlap with comfortable visual durations
    const low = Math.max(profile.minDurationMs, tMinForC);
    const high = Math.min(profile.maxDurationMs, tMaxForC);

    if (low <= high) {
      const durationMs = clamp(tPreferred, low, high);
      const c = (absVel * durationMs) / absDelta;
      return {
        mode: 'hermite',
        startY,
        targetY,
        velocity,
        durationMs,
        c: clamp(c, 1.55, 3.0),
      };
    }

    // Target is close and flick was fast -> fast crisp settle without jarring reversal
    if (tMaxForC < profile.minDurationMs) {
      // Allow a slightly shorter natural settle down to 190ms if needed so c <= 3.0 holds
      const fastDuration = Math.max(190, tMaxForC);
      const c = clamp((absVel * fastDuration) / absDelta, 1.55, 3.0);
      return {
        mode: 'hermite',
        startY,
        targetY,
        velocity,
        durationMs: fastDuration,
        c,
      };
    }

    // Target is far and flick was gentle -> smoothly bridge with a gentle ease-out
    const bridgeDuration = clamp(Math.sqrt(absDelta) * 34, 650, profile.maxDurationMs);
    const c = clamp((absVel * bridgeDuration) / absDelta, 0.35, 1.55);
    return {
      mode: 'hermite',
      startY,
      targetY,
      velocity,
      durationMs: bridgeDuration,
      c,
    };
  }

  // Stationary / non-gesture trigger (scroll-top, motion-flip, remote, timed)
  // or redirect if forced without direction guard.
  const durationMs = clamp(
    360 + Math.sqrt(absDelta) * 20,
    420,
    allowRedirect ? 1150 : 950
  );
  return {
    mode: absVel >= minMeaningfulVel ? 'redirect' : 'glide',
    startY,
    targetY,
    velocity: absVel >= minMeaningfulVel ? velocity : 0,
    durationMs,
    c: 3,
  };
}

/**
 * Samples position along a computed trajectory at elapsedMs.
 */
export function sampleTrajectory(trajectory, elapsedMs) {
  const { mode, startY, targetY, durationMs, c, velocity } = trajectory;
  const u = clamp(elapsedMs / Math.max(1, durationMs), 0, 1);

  if (mode === 'hermite') {
    const progress = evaluateHermiteProgress(u, c);
    return {
      y: startY + (targetY - startY) * progress,
      done: u >= 1,
    };
  }

  if (mode === 'redirect' && Math.abs(velocity) > 0.05) {
    // Smoothly damp out initial opposing velocity in the first ~180ms while gliding
    const ease = 1 - Math.pow(1 - u, 3);
    const bleed = velocity * durationMs * 0.09 * u * Math.pow(1 - u, 2.4);
    return {
      y: startY + (targetY - startY) * ease + bleed,
      done: u >= 1,
    };
  }

  // Smooth quintic/cubic-out glide from rest
  const ease = 1 - Math.pow(1 - u, 3);
  return {
    y: startY + (targetY - startY) * ease,
    done: u >= 1,
  };
}

/**
 * Given a target item's bounds [itemTop, itemBottom] inside the scroll track
 * and the viewport height, returns the ideal scrollY (and focal band) that
 * places the target item clearly in the spectator's visual center.
 */
export function resolveTargetScrollRange({
  itemTop,
  itemHeight,
  viewportHeight,
  maxScroll,
  headerOffset = 0,
  preferredOffsetRatio = 0.44,
}) {
  const usableHeight = Math.max(120, viewportHeight - headerOffset);
  const itemCenter = itemTop + itemHeight / 2;
  const idealAnchor = headerOffset + usableHeight * preferredOffsetRatio;
  const idealY = clamp(itemCenter - idealAnchor, 0, Math.max(0, maxScroll));

  // Allow up to +-14% of usable height leeway inside the target card's focal zone
  // so a velocity-matched trajectory can land naturally without overshooting.
  const bandMargin = Math.min(itemHeight * 0.22, usableHeight * 0.12);
  const minY = clamp(idealY - bandMargin, 0, Math.max(0, maxScroll));
  const maxY = clamp(idealY + bandMargin, 0, Math.max(0, maxScroll));

  return { idealY, minY, maxY };
}

/**
 * Picks the targetY inside [minY, maxY] that yields the cleanest Hermite slope
 * for the current position and release velocity.
 */
export function pickOptimalTargetY({
  startY,
  velocity,
  range,
  scrollFeel = 'standard',
}) {
  const { idealY, minY, maxY } = range;
  const profile = SCROLL_PROFILES[scrollFeel] ?? SCROLL_PROFILES.standard;
  const absVel = Math.abs(velocity);
  if (absVel < 0.08) return idealY;

  // Desired delta = velocity * tau-like preferred distance
  const desiredDistance = absVel * (profile.tauMs * 1.15);
  const desiredY = startY + Math.sign(velocity) * desiredDistance;
  return clamp(desiredY, minY, maxY);
}

/**
 * Pure session state controller for Inertia.
 * Keeps trigger counting, arming/disarming, and commitTarget independent of DOM.
 */
export class InertiaSession {
  constructor(initialConfig = {}) {
    this.config = { ...DEFAULT_CONFIG, ...initialConfig };
    this.status = 'idle'; // 'idle' | 'armed' | 'committed' | 'triggered'
    this.swipesUsed = 0;
    this.armedAt = 0;
    this.lastCommitSource = null;
    this.listeners = new Set();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event, detail = {}) {
    for (const fn of this.listeners) {
      fn({ event, status: this.status, swipesUsed: this.swipesUsed, ...detail });
    }
  }

  updateConfig(patch) {
    this.config = { ...this.config, ...patch };
    this.emit('config');
  }

  arm(now = Date.now()) {
    this.status = 'armed';
    this.swipesUsed = 0;
    this.armedAt = now;
    this.lastCommitSource = null;
    this.emit('armed');
  }

  disarm() {
    this.status = 'idle';
    this.swipesUsed = 0;
    this.lastCommitSource = null;
    this.emit('disarmed');
  }

  /**
   * Called on each user scroll gesture release (with velocity in px/ms).
   * Returns { shouldCommit, reason } without touching the DOM.
   */
  recordSwipeRelease({ velocity, currentY, targetY }) {
    if (this.status !== 'armed') {
      return { shouldCommit: false, reason: 'not-armed' };
    }

    // Ignore tiny taps that barely moved
    if (Math.abs(velocity) < 0.04) {
      return { shouldCommit: false, reason: 'tap' };
    }

    this.swipesUsed += 1;
    this.emit('swipe', { velocity, swipesUsed: this.swipesUsed });

    if (this.config.triggerType === 'swipe-count') {
      const needed = Math.max(1, Number(this.config.swipeCount) || 3);
      if (this.swipesUsed >= needed) {
        const delta = targetY - currentY;
        const headingTowardTarget = delta * velocity > 0 || Math.abs(delta) < 12;
        if (this.config.directionGuard && !headingTowardTarget) {
          this.emit('guard-hold', { currentY, targetY, velocity });
          return { shouldCommit: false, reason: 'direction-guard' };
        }
        return { shouldCommit: true, reason: 'swipe-count' };
      }
    }

    if (this.config.triggerType === 'timed') {
      const elapsed = Date.now() - this.armedAt;
      if (elapsed >= Math.max(500, Number(this.config.timedDelayMs) || 4000)) {
        const delta = targetY - currentY;
        const headingTowardTarget = delta * velocity > 0 || Math.abs(delta) < 12;
        if (!this.config.directionGuard || headingTowardTarget) {
          return { shouldCommit: true, reason: 'timed' };
        }
      }
    }

    return { shouldCommit: false, reason: 'counting' };
  }

  /**
   * Unified target commit entry point. Every trigger (swipe count, scroll-top,
   * motion flip, corner tap, timed fuse, or remote/Watch command) calls this.
   */
  commitTarget(source = 'manual') {
    if (this.status !== 'armed') return false;
    this.status = 'committed';
    this.lastCommitSource = source;
    this.emit('commit', { source, targetItemId: this.config.targetItemId });
    return true;
  }

  completeCommit() {
    if (this.status !== 'committed') return;
    // Auto-disarm after landing so post-revelation scrolling feels 100% genuine.
    this.status = 'triggered';
    this.emit('triggered', {
      source: this.lastCommitSource,
      targetItemId: this.config.targetItemId,
    });
  }
}

/**
 * Encodes and decodes Momentum borrowed-device routine payloads into a
 * compact URL-safe base64 string (no backend required).
 */
export function encodeMomentumPayload(payload) {
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function decodeMomentumPayload(token) {
  try {
    const padded = token.replace(/-/g, '+').replace(/_/g, '/')
      + '='.repeat((4 - (token.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}
