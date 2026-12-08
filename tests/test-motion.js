// Motion buffers (PMOVE / NTYPE / MTYPE), CANCEL modes, servo-period timing,
// WAIT LOADED / IDLE, limits, following error and timeslicing. Inline programs
// only: no project needed.
'use strict';
const { parse } = require('../js/sim/trio-parser.js');
const { TrioRuntime } = require('../js/sim/trio-runtime.js');
const TrioMachine = require('../js/sim/trio-machine.js');
let pass = 0, fail = 0;
const ck = (n, c, x) => { c ? (pass++, console.log('  PASS', n, x ?? '')) : (fail++, console.log('  FAIL', n, x ?? '')); };

const HEAD = 'BASE(0)\nWDOG = ON\nSERVO = 1\nSPEED = 10\nACCEL = 100\nDECEL = 100\n';
// Run `src` (after HEAD unless raw) for up to `ms`; `each(m, rt, t)` per tick.
function run(src, ms, mopts, ropts, each) {
  const m = new TrioMachine(mopts || {});
  const rt = new TrioRuntime(m, ropts || {});
  const r = parse(src, {});
  if (r.errors && r.errors.length) throw new Error('parse: ' + JSON.stringify(r.errors));
  rt.loadProgram('T', r.statements); rt.boot('T', 1);
  for (let t = 0; t < ms; t++) { rt.tick(1); if (each) each(m, rt, t); }
  return { m, rt, ax: m.axis(0), pos: +m.axis(0).mpos.toFixed(3) };
}
const hold = 'loop:\nWA(10)\nGOTO loop\n';

// 1. a move is loaded at the next servo period, not by the statement
{
  const { m } = run(HEAD + 'MOVEABS(10)\nVR(1) = MTYPE\nWA(2)\nVR(2) = MTYPE\n' + hold, 20);
  ck('MOVEABS: MTYPE still idle in the same scan', m.getVr(1) === 0, m.getVr(1));
  ck('MOVEABS: running after the next servo period', m.getVr(2) === 2, m.getVr(2));
}

// 2. a second move waits in NTYPE and runs after the first (no replacement)
{
  let maxp = -1;
  const { m, pos } = run(HEAD + 'MOVEABS(10)\nMOVEABS(0)\nWA(5)\nVR(3) = NTYPE\nVR(4) = MTYPE\nWAIT IDLE\nVR(5) = 1\n' + hold, 6000,
    null, null, (mm) => { maxp = Math.max(maxp, mm.axis(0).mpos); });
  ck('second move buffered in NTYPE', m.getVr(3) === 2 && m.getVr(4) === 2, { ntype: m.getVr(3), mtype: m.getVr(4) });
  ck('first move completed before the second ran', maxp > 9.99, maxp.toFixed(3));
  ck('WAIT IDLE waited for both moves', m.getVr(5) === 1 && Math.abs(pos) < 0.01, { done: m.getVr(5), pos });
}

// 3. three moves fit (MTYPE, NTYPE, PMOVE); a fourth blocks the program
//    until the first has finished
{
  let freedAt = -1, thirdAt = -1;
  run(HEAD + 'MOVEABS(10)\nMOVEABS(20)\nMOVEABS(30)\nVR(6) = 1\nMOVEABS(40)\nVR(6) = 2\n' + hold, 4000, null, null,
    (mm, rt, t) => { if (thirdAt < 0 && mm.getVr(6) >= 1) thirdAt = t; if (freedAt < 0 && mm.getVr(6) === 2) freedAt = t; });
  ck('third move is accepted into PMOVE within 3 servo periods', thirdAt >= 0 && thirdAt <= 3, 'at ' + thirdAt + ' ms');
  ck('fourth move blocks until the first has finished', freedAt > 900, 'released at ' + freedAt + ' ms');
}

// 4. CANCEL stops the current move; the NTYPE move then runs
{
  const { pos, ax } = run(HEAD + 'FORWARD\nMOVEABS(0)\nWA(300)\nCANCEL\n' + hold, 4000);
  ck('CANCEL: buffered MOVEABS(0) ran after FORWARD stopped', Math.abs(pos) < 0.01 && ax.mtype === 0, pos);
}

// 5. CANCEL(1) clears NTYPE only
{
  const { m } = run(HEAD + 'FORWARD\nMOVEABS(0)\nWA(5)\nCANCEL(1)\nWA(5)\nVR(7) = NTYPE\nVR(8) = MTYPE\n' + hold, 50);
  ck('CANCEL(1): NTYPE cleared, FORWARD still running', m.getVr(7) === 0 && m.getVr(8) === 10, { ntype: m.getVr(7), mtype: m.getVr(8) });
}

// 6-8. CANCEL(2) then a new move: ordered (default) vs cancelSamePeriod
const startThenReturn = (gap) => HEAD + 'MOVEABS(10)\nWAIT IDLE\nCANCEL(2)\n' + (gap ? 'WA(5)\n' : '') + 'MOVEABS(0)\nWAIT IDLE\n' + hold;
{
  const { pos } = run(startThenReturn(false), 6000);
  ck('CANCEL(2) then MOVEABS(0), same scan, default: move survives', Math.abs(pos) < 0.01, pos);
}
{
  const { pos } = run(startThenReturn(false), 6000, { cancelSamePeriod: true });
  ck('cancelSamePeriod: MOVEABS(0) issued straight after CANCEL(2) is lost', Math.abs(pos - 10) < 0.01, pos);
}
{
  const { pos } = run(startThenReturn(true), 6000, { cancelSamePeriod: true });
  ck('cancelSamePeriod: WA(5) between them, the move runs', Math.abs(pos) < 0.01, pos);
}
{
  const { pos } = run(startThenReturn(false), 6000, { motionModel: 'immediate', cancelSamePeriod: true });
  ck('immediate model: cancelSamePeriod has no effect', Math.abs(pos) < 0.01, pos);
}

// 9. WAIT LOADED returns once the buffered move has been loaded
{
  let t2 = -1;
  run(HEAD + 'MOVEABS(10)\nMOVEABS(0)\nWAIT LOADED\nVR(9) = 1\n' + hold, 4000, null, null,
    (mm, rt, t) => { if (t2 < 0 && mm.getVr(9) === 1) t2 = t; });
  ck('WAIT LOADED waits until NTYPE has loaded (first move done)', t2 > 900, 'at ' + t2 + ' ms');
}

// 10. TICKS counts servo periods
{
  const { m } = run('TICKS = 1000\nWA(1000)\nVR(10) = TICKS\n' + hold, 1100, { servoPeriod: 2000 });
  ck('SERVO_PERIOD 2000: TICKS falls 500 in 1 s', Math.abs(m.getVr(10) - 500) <= 1, m.getVr(10));
  const r = run('TICKS = 1000\nWA(1000)\nVR(10) = TICKS\n' + hold, 1100);
  ck('SERVO_PERIOD 1000: TICKS falls 1000 in 1 s', Math.abs(r.m.getVr(10)) <= 1, r.m.getVr(10));
}

// 11. moves load only on servo-period boundaries
{
  let loadedAt = -1;
  run(HEAD + 'WA(1)\nMOVEABS(10)\n' + hold, 10, { servoPeriod: 4000 }, null,
    (mm, rt, t) => { if (loadedAt < 0 && mm.axis(0).mtype === 2) loadedAt = t; });
  ck('SERVO_PERIOD 4000: the move loads on the 4 ms boundary', loadedAt === 3, 'tick ' + loadedAt);
}

// 12. soft limits
{
  const { m, ax } = run(HEAD + 'FS_LIMIT = 5\nRS_LIMIT = -5\nMOVEABS(10)\nWAIT IDLE\nVR(11) = AXISSTATUS\nVR(12) = MPOS\nMOVEABS(0)\nWAIT IDLE\nVR(13) = AXISSTATUS\n' + hold, 6000);
  ck('FS_LIMIT stops a move past it (bit 9 set)', (m.getVr(11) & 512) && m.getVr(12) >= 5 && m.getVr(12) < 6, { status: m.getVr(11), pos: m.getVr(12) });
  ck('moving back inside the limit is allowed and clears bit 9', Math.abs(ax.mpos) < 0.01 && m.getVr(13) === 0, { pos: ax.mpos, status: m.getVr(13) });
}
{
  const { pos } = run(HEAD + 'FS_LIMIT = 5\nREP_DIST = 1\nMOVEABS(10)\nWAIT IDLE\n' + hold, 6000);
  ck('FS_LIMIT beyond REP_DIST is disabled', Math.abs(pos - 10) < 0.01, pos);
}

// 13. hardware limit switch (injected), only with REV_IN set
{
  const src = HEAD + 'REV_IN = 2\nREVERSE\n' + hold;
  const m = new TrioMachine({}); const rt = new TrioRuntime(m, {});
  rt.loadProgram('T', parse(src, {}).statements); rt.boot('T', 1);
  m.setLimitSwitch(0, 'rev', true);
  for (let t = 0; t < 500; t++) rt.tick(1);
  ck('REV_IN: tripped switch blocks reverse motion, bit 5 set', Math.abs(m.axis(0).mpos) < 0.05 && (m.axis(0).axisstatus & 32), { pos: m.axis(0).mpos, status: m.axis(0).axisstatus });
  const r = run(HEAD + 'REVERSE\n' + hold, 500, null, null, (mm, rr, t) => { if (t === 0) mm.setLimitSwitch(0, 'rev', true); });
  ck('without REV_IN the switch has no effect', r.pos < -1, r.pos);
}

// 14. following error -> motion error -> WDOG off; DATUM(0) clears it
{
  const src = HEAD + 'FE_LIMIT = 0.5\n' + 'loop:\nVR(14) = MOTION_ERROR\nVR(15) = ERROR_AXIS\nVR(16) = AXISSTATUS\nIF VR(20) = 1 THEN\n  VR(20) = 0\n  DATUM(0)\nENDIF\nWA(10)\nGOTO loop\n';
  const m = new TrioMachine({}); const rt = new TrioRuntime(m, {});
  rt.loadProgram('T', parse(src, {}).statements); rt.boot('T', 1);
  for (let t = 0; t < 50; t++) rt.tick(1);
  m.setFollowingError(0, 1);
  for (let t = 0; t < 50; t++) rt.tick(1);
  ck('FE over FE_LIMIT: bit 8, MOTION_ERROR, WDOG off', (m.getVr(16) & 256) && m.getVr(14) === 1 && m.getVr(15) === 0 && m.getWdog() === 0,
    { status: m.getVr(16), me: m.getVr(14), wdog: m.getWdog() });
  m.setFollowingError(0, 0); m.setVr(20, 1);
  for (let t = 0; t < 50; t++) rt.tick(1);
  ck('DATUM(0) clears it once the FE is gone', m.getVr(16) === 0 && m.getVr(14) === 0, { status: m.getVr(16), me: m.getVr(14) });
}

// 15. timeslicing: a long scan is split across ticks
{
  const src = 'FOR i = 1 TO 100\n  VR(30) = VR(30) + 1\nNEXT i\nVR(31) = 1\n' + hold;
  let doneAt = -1;
  run(src, 200, null, { opsPerTick: 20 }, (mm, rt, t) => { if (doneAt < 0 && mm.getVr(31) === 1) doneAt = t; });
  ck('opsPerTick 20: a 100-pass loop takes several ticks', doneAt > 5, 'done at tick ' + doneAt);
  let d2 = -1;
  run(src, 200, null, null, (mm, rt, t) => { if (d2 < 0 && mm.getVr(31) === 1) d2 = t; });
  ck('default: the same loop finishes in one tick', d2 === 0, 'done at tick ' + d2);
}

// 16. a stopped program loses its PMOVE move
{
  const m = new TrioMachine({}); const rt = new TrioRuntime(m, {});
  rt.loadProgram('T', parse(HEAD + 'MOVEABS(10)\nMOVEABS(20)\nMOVEABS(30)\n' + hold, {}).statements); rt.boot('T', 1);
  for (let t = 0; t < 20; t++) rt.tick(1);
  const had = m.pmove.size;
  rt.stopProcessNum(1);
  for (let t = 0; t < 6000; t++) rt.tick(1);
  ck('STOP clears the process PMOVE (third move never runs)', had === 1 && m.pmove.size === 0 && Math.abs(m.axis(0).mpos - 20) < 0.01,
    { had, now: m.pmove.size, pos: m.axis(0).mpos });
}

// 17. immediate model keeps the old behaviour (a new move replaces the running one)
{
  let maxp = -1;
  run(HEAD + 'MOVEABS(10)\nWA(200)\nMOVEABS(0)\n' + hold, 3000, { motionModel: 'immediate' }, null, (mm) => { maxp = Math.max(maxp, mm.axis(0).mpos); });
  ck('immediate: MOVEABS replaces the running move', maxp < 9, maxp.toFixed(3));
}

console.log(`\n  Motion: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
