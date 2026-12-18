import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InertiaSession,
  computeForceTrajectory,
  decodeMomentumPayload,
  encodeMomentumPayload,
  evaluateHermiteProgress,
  evaluateHermiteVelocityFactor,
  pickOptimalTargetY,
  resolveTargetScrollRange,
  sampleTrajectory,
} from '../inertia-engine.mjs';

test('Hermite deceleration curve matches initial velocity, stops at target, and never reverses', () => {
  const startY = 400;
  const targetY = 1850;
  const velocity = 1.65; // px/ms

  const traj = computeForceTrajectory({
    startY,
    targetY,
    velocity,
    scrollFeel: 'standard',
  });

  assert.equal(traj.mode, 'hermite');
  assert.ok(traj.c >= 1.55 && traj.c <= 3.0, `Expected c in [1.55, 3.0], got ${traj.c}`);

  // Check initial velocity continuity: dy/dt at t=0 equals release velocity
  const dt = 0.001;
  const p0 = sampleTrajectory(traj, 0).y;
  const p1 = sampleTrajectory(traj, dt).y;
  const initialSlope = (p1 - p0) / dt;
  assert.ok(Math.abs(initialSlope - velocity) < 0.02, `Initial slope ${initialSlope} != ${velocity}`);

  // Check monotonic progression and strict deceleration
  let prevY = startY - 1;
  let prevVel = Infinity;
  for (let i = 0; i <= 50; i += 1) {
    const u = i / 50;
    const progress = evaluateHermiteProgress(u, traj.c);
    const velFactor = evaluateHermiteVelocityFactor(u, traj.c);
    const { y } = sampleTrajectory(traj, u * traj.durationMs);
    assert.ok(y >= prevY - 1e-6, `Trajectory reversed at u=${u}`);
    assert.ok(velFactor >= -1e-6, `Negative velocity factor at u=${u}`);
    assert.ok(velFactor <= prevVel + 1e-6, `Mid-flight acceleration at u=${u}`);
    assert.ok(progress >= 0 && progress <= 1.0001);
    prevY = y;
    prevVel = velFactor;
  }

  const endSample = sampleTrajectory(traj, traj.durationMs);
  assert.equal(endSample.done, true);
  assert.ok(Math.abs(endSample.y - targetY) < 1e-6);
});

test('Target offset resolves dynamically from layout bounds and picks optimal band', () => {
  const range = resolveTargetScrollRange({
    itemTop: 2400,
    itemHeight: 420,
    viewportHeight: 800,
    maxScroll: 5000,
  });

  assert.ok(range.minY < range.idealY && range.idealY < range.maxY);

  const chosenDown = pickOptimalTargetY({
    startY: 1600,
    velocity: 1.8,
    range,
    scrollFeel: 'standard',
  });
  assert.ok(chosenDown >= range.minY && chosenDown <= range.maxY);
});

test('Independent triggers feed the same commitTarget action and auto-disarm on completion', () => {
  const session = new InertiaSession({
    targetItemId: 'gal-14',
    triggerType: 'swipe-count',
    swipeCount: 3,
    directionGuard: true,
  });

  const events = [];
  session.subscribe(e => events.push(e.event));

  session.arm(1000);
  assert.equal(session.status, 'armed');

  // Swipe 1 & 2: counting
  assert.equal(session.recordSwipeRelease({ velocity: 1.2, currentY: 100, targetY: 2000 }).shouldCommit, false);
  assert.equal(session.recordSwipeRelease({ velocity: 1.1, currentY: 500, targetY: 2000 }).shouldCommit, false);

  // Swipe 3 in wrong direction -> held by direction guard
  const wrongDir = session.recordSwipeRelease({ velocity: -1.0, currentY: 800, targetY: 2000 });
  assert.equal(wrongDir.shouldCommit, false);
  assert.equal(wrongDir.reason, 'direction-guard');

  // Swipe 4 toward target -> commits!
  const rightDir = session.recordSwipeRelease({ velocity: 1.4, currentY: 700, targetY: 2000 });
  assert.equal(rightDir.shouldCommit, true);

  assert.equal(session.commitTarget('swipe-count'), true);
  assert.equal(session.status, 'committed');
  session.completeCommit();
  assert.equal(session.status, 'triggered');

  // Remote trigger works identically on a fresh arm
  session.arm(2000);
  assert.equal(session.commitTarget('remote'), true);
  assert.equal(session.lastCommitSource, 'remote');
  session.completeCommit();
  assert.equal(session.status, 'triggered');
  assert.ok(events.includes('commit'));
  assert.ok(events.includes('triggered'));
});

test('Momentum payload encodes and decodes routine config cleanly', () => {
  const original = {
    channel: 'cinema',
    targetItemId: 'cin-07',
    triggerType: 'swipe-count',
    swipeCount: 3,
    directionGuard: true,
  };
  const token = encodeMomentumPayload(original);
  const decoded = decodeMomentumPayload(token);
  assert.deepEqual(decoded, original);
  assert.equal(decodeMomentumPayload('%%%invalid%%%'), null);
});
