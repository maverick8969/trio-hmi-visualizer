// ============================================================
// trio-machine.js — Simulated Trio controller hardware
// ------------------------------------------------------------
// Everything the VM touches that isn't language semantics: the VR
// table, motion axes (with simple ramp physics), digital + analog
// I/O banks, the software WDOG / STO, and EtherCAT / Modbus / CoE
// command stubs that return "healthy" so the boot sequence and comms
// programs proceed. Physics that couple outputs->sensors (thermal,
// flow) live in trio-plant.js, which reads/writes through this object.
//
// The VM calls: getVr/setVr, getAxisParam/setAxisParam, motion,
// op/readOp, inRead, ain, getAout/setAout, dvIn/setDvOut, tableGet/
// tableSet, getWdog/setWdog, ethercat/coRead/coWrite, step, axisIdle,
// axisLoaded, clearProcess.
//
// Motion model (motionModel 'buffered', the default): a move a program
// issues waits in that process's one-deep PMOVE buffer and is loaded at the
// next servo period into the axis's current move (MTYPE) if the axis is idle,
// else into its next-move buffer (NTYPE), where it runs once the current move
// ends. A second move while PMOVE is still full blocks the program. CANCEL
// stops the current move (the NTYPE move then runs), CANCEL(1) clears NTYPE,
// CANCEL(2) clears the current move, NTYPE and the PMOVE buffers for the
// axis; all of them, and RAPIDSTOP, take effect at the next servo period.
// cancelSamePeriod: a CANCEL(2) also clears a move issued after it in the
// same servo period (one suspected firmware ordering; off by default).
// motionModel 'immediate' keeps the old behaviour: every command acts at once
// and a new move replaces the running one.
// ============================================================
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.TrioMachine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MTYPE_IDLE = 0, MTYPE_MOVE = 1, MTYPE_MOVEABS = 2, MTYPE_FORWARD = 10, MTYPE_REVERSE = 11;
  // move verbs that go through the PMOVE / NTYPE buffers, and their MTYPE
  const MOVE_MTYPE = { MOVE: MTYPE_MOVE, MOVEABS: MTYPE_MOVEABS, FORWARD: MTYPE_FORWARD, REVERSE: MTYPE_REVERSE };
  // Trio default ERRORMASK: comms error (2), remote drive error (3), following error (8)
  const DEFAULT_ERRORMASK = 268;
  const LIMIT_BITS = 16 | 32 | 512 | 1024;   // live: hardware and soft limits
  const LATCHED_BITS = 256;                  // following error, cleared by DATUM(0)

  class Axis {
    constructor(num) {
      this.num = num;
      this.sp = 0;          // SPEED (demand magnitude)
      this.accel = 1000;
      this.decel = 1000;
      this.mspeed = 0;      // measured speed (signed)
      this.mpos = 0;        // measured position
      this.dpos = 0;        // demand position
      this.mtype = MTYPE_IDLE;
      this.servo = 0;
      this.enable = 0;
      this.axisstatus = 0;  // fault bitfield
      this.dir = 0;         // commanded direction: +1 fwd, -1 rev, 0 stop
      this.moveTarget = null; // for MOVE/MOVEABS
      this.homed = 0;
      this.params = {};     // misc axis params (gains, ratios, config)
      this.faultFollowing = false;
      this.next = null;     // NTYPE: buffered move {cmd, args}
      this.feInject = 0;    // injected following error (units): MPOS = DPOS - feInject
      this.limitHit = { fwd: false, rev: false }; // injected hardware limit switches
    }
  }

  class TrioMachine {
    constructor(opts) {
      opts = opts || {};
      this.numAxes = opts.numAxes || 8;
      this.vrSize = opts.vrSize || 8192;
      this.vr = new Float64Array(this.vrSize);
      // Optional external VR backend (e.g. the visualizer's vrStore) so the
      // running code and the HMI share ONE source of truth. When present,
      // getVr/setVr delegate to it and HMI bindings react to writes.
      this.vrBackend = opts.vrBackend || null;
      this.table = new Float64Array(opts.tableSize || 16000);
      this.axes = [];
      for (let i = 0; i < this.numAxes; i++) this.axes.push(new Axis(i));
      this.op = this.op.bind(this);
      this.opState = new Uint8Array(64);
      this.ain = this._ain.bind(this);
      this.ainVals = new Float64Array(32);
      this.aoutVals = new Float64Array(32);
      this.dvInVals = new Float64Array(32);   // thermocouple/RTD device inputs (centi-degC)
      this.dvOutVals = new Float64Array(32);
      this.wdog = 0;
      this.servoPeriod = opts.servoPeriod || 1000; // us (SERVO_PERIOD)
      this.motionModel = opts.motionModel || 'buffered';   // 'buffered' | 'immediate'
      this.cancelSamePeriod = !!opts.cancelSamePeriod;
      this._servoAccUs = 0;
      this._seq = 0;
      this._reqs = [];          // cancels waiting for the next servo period
      this.pmove = new Map();   // process number -> {axis, cmd, args, seq}
      this.motionError = 0;
      this.errorAxis = -1;
      this.ethercatState = 0;  // 0=init/stopped,1=preop,2=safeop,3=op
      this.vrSink = opts.vrSink || null;   // optional external store (browser vrStore mirror)
      this.startEpoch = opts.startEpochMs || 0;
      this.faults = { estopHeld: false, meterCommsLoss: false, ethercatDrop: false };
      this.eventSink = opts.eventSink || null;
      // physical E-stop line: 1 = healthy/released, 0 = pressed. Default released.
      this.estopLine = 1;
      // traverse home-switch trip position (axis 0 units); homing forwards to it
      this.homeSwitchPos = opts.homeSwitchPos != null ? opts.homeSwitchPos : 2.0;
      // axes that measure speed in rpm (position integrates in revs, /60);
      // all others integrate mpos += mspeed*dt (Trio units/sec convention).
      this.rpmAxes = opts.rpmAxes || { 1: true, 2: true, 3: true, 5: true };
      // axes NOT on the EtherCAT servo torque path — the nip-roll Optidrive
      // (4) and the mixer VFD (5) are analog/PDO driven; the plant owns their
      // mspeed, so step() skips the servo ramp/STO logic for them.
      this.externalAxes = opts.externalAxes || { 4: true, 5: true };
    }

    // ---- VR ----
    getVr(i) {
      i = Math.round(i);
      if (this.vrBackend) return this.vrBackend.get(i) || 0;
      return (i >= 0 && i < this.vrSize) ? this.vr[i] : 0;
    }
    setVr(i, v) {
      i = Math.round(i);
      if (this.vrBackend) { this.vrBackend.set(i, v); if (this.vrSink) this.vrSink(i, v); return; }
      if (i < 0 || i >= this.vrSize) return;
      this.vr[i] = v;
      if (this.vrSink) this.vrSink(i, v);
    }

    // ---- TABLE ----
    tableGet(i) { i = Math.round(i); return (i >= 0 && i < this.table.length) ? this.table[i] : 0; }
    tableSet(i, v) { i = Math.round(i); if (i >= 0 && i < this.table.length) this.table[i] = v; }

    // ---- WDOG / STO ----
    getWdog() { return this.wdog; }
    setWdog(v) { this.wdog = v ? 1 : 0; }

    // ---- digital I/O ----
    op(args, proc) {
      if (!args || !args.length) return;
      if (args.length === 1) {
        const mask = Math.round(args[0]);
        for (let i = 0; i < 24; i++) this.opState[i] = (mask >> i) & 1;
      } else if (args.length === 2) {
        this.opState[Math.round(args[0])] = args[1] ? 1 : 0;
      } else {
        const first = Math.round(args[0]), count = Math.round(args[1]), val = args[2] ? 1 : 0;
        for (let k = 0; k < count; k++) { const ch = first + k; if (ch >= 0 && ch < this.opState.length) this.opState[ch] = val; }
      }
    }
    readOp(ch) { ch = Math.round(ch); return this.opState[ch] ? 1 : 0; }

    inRead(ch, ch2) {
      ch = Math.round(ch);
      // IN 0 = safety E-stop line (1 = healthy, 0 = pressed). Fault overrides.
      if (ch === 0) return (this.estopLine && !this.faults.estopHeld) ? 1 : 0;
      // Forced by the UI / test takes precedence.
      if (this.inForced && this.inForced[ch] !== undefined) return this.inForced[ch];
      // IN 1 = traverse home switch: active once the traverse (axis 0) has run
      // forward past the home-switch position (drives the DATUM homing search).
      // Modeled as the logical reading the code expects (INVERT_IN is recorded
      // but not re-applied here — see homeSwitchPos).
      if (ch === 1) return (this.axes[0].mpos >= this.homeSwitchPos) ? 1 : 0;
      return this.inState ? (this.inState[ch] ? 1 : 0) : 0;
    }
    setIn(ch, v) { if (!this.inForced) this.inForced = {}; this.inForced[Math.round(ch)] = v ? 1 : 0; }
    clearInForce(ch) { if (this.inForced) delete this.inForced[Math.round(ch)]; }

    // ---- analog ----
    _ain(ch) { ch = Math.round(ch); return this.ainVals[ch] || 0; }
    setAin(ch, v) { ch = Math.round(ch); if (ch >= 0 && ch < this.ainVals.length) this.ainVals[ch] = v; }
    getAout(ch) { ch = Math.round(ch); return this.aoutVals[ch] || 0; }
    setAout(ch, v) { ch = Math.round(ch); if (ch >= 0 && ch < this.aoutVals.length) this.aoutVals[ch] = v; }
    dvIn(ch) { ch = Math.round(ch); return this.dvInVals[ch] || 0; }
    setDvIn(ch, v) { ch = Math.round(ch); if (ch >= 0 && ch < this.dvInVals.length) this.dvInVals[ch] = v; }
    setDvOut(ch, v) { ch = Math.round(ch); if (ch >= 0 && ch < this.dvOutVals.length) this.dvOutVals[ch] = v ? (v === true ? 1 : v) : 0; }
    getDvOut(ch) { ch = Math.round(ch); return this.dvOutVals[ch] || 0; }

    // ---- axes ----
    axis(n) { n = Math.round(n); return (n >= 0 && n < this.axes.length) ? this.axes[n] : this.axes[0]; }

    getAxisParam(n, name) {
      const ax = this.axis(n);
      switch (name) {
        case 'MSPEED': return ax.mspeed;
        case 'SPEED': return ax.sp;
        case 'ACCEL': return ax.accel;
        case 'DECEL': return ax.decel;
        case 'MPOS': return ax.mpos;
        case 'DPOS': return ax.dpos;
        case 'MTYPE': return ax.mtype;
        case 'NTYPE': return this.motionModel === 'immediate' ? ax.mtype : (ax.next ? MOVE_MTYPE[ax.next.cmd] : MTYPE_IDLE);
        case 'FE': return ax.dpos - ax.mpos;
        case 'ERRORMASK': return ax.params.ERRORMASK !== undefined ? ax.params.ERRORMASK : DEFAULT_ERRORMASK;
        case 'AXISSTATUS': return ax.axisstatus;
        case 'SERVO': return ax.servo;
        case 'AXIS_ENABLE': case 'DRIVE_ENABLE': return ax.enable;
        case 'REMAIN': return ax.moveTarget != null ? (ax.moveTarget - ax.mpos) : 0;
        default: return ax.params[name] !== undefined ? ax.params[name] : 0;
      }
    }

    setAxisParam(n, name, val) {
      const ax = this.axis(n);
      switch (name) {
        case 'SPEED': ax.sp = val; break;
        case 'ACCEL': ax.accel = Math.abs(val) || ax.accel; break;
        case 'DECEL': ax.decel = Math.abs(val) || ax.decel; break;
        case 'MPOS': ax.mpos = val; ax.dpos = val + ax.feInject; break;
        case 'DPOS': ax.dpos = val; ax.mpos = val - ax.feInject; break;
        case 'MTYPE': ax.mtype = val; break;
        case 'SERVO': ax.servo = val ? 1 : 0; break;
        case 'AXIS_ENABLE': case 'DRIVE_ENABLE': ax.enable = val ? 1 : 0; break;
        case 'AXISSTATUS': ax.axisstatus = val; break;
        default: ax.params[name] = val; break;
      }
    }

    // WAIT IDLE: nothing running, buffered or waiting to load on the axis.
    axisIdle(n, proc) {
      const ax = this.axis(n);
      if (this.motionModel === 'immediate') return ax.mtype === MTYPE_IDLE;
      return ax.mtype === MTYPE_IDLE && this.axisLoaded(n, proc);
    }
    // WAIT LOADED: no move left in NTYPE or in the process's PMOVE for the
    // axis, and no cancel waiting for the next servo period.
    axisLoaded(n, proc) {
      n = Math.round(n);
      const ax = this.axis(n);
      if (ax.next) return false;
      if (this._reqs.some(r => r.axis === n || r.axis === -1)) return false;
      if (proc) { const e = this.pmove.get(proc.num); if (e && e.axis === n) return false; }
      return true;
    }
    // A stopped process loses its PMOVE move (called by the runtime).
    clearProcess(num) { this.pmove.delete(num); }

    // Returns {block: true} when the program must wait (PMOVE full).
    motion(cmd, n, args, proc) {
      if (this.motionModel === 'immediate' || !proc) return this._motionNow(cmd, n, args);
      if (cmd === 'RAPIDSTOP') { this._reqs.push({ axis: -1, mode: 2, seq: ++this._seq }); return; }
      n = Math.round(n);
      if (cmd === 'CANCEL') {
        const mode = args.length ? Math.round(args[0]) : 0;
        this._reqs.push({ axis: n, mode, seq: ++this._seq });
        return;
      }
      if (MOVE_MTYPE[cmd] !== undefined) {
        if (this.pmove.has(proc.num)) return { block: true };
        this.pmove.set(proc.num, { axis: n, cmd, args: args.slice(), seq: ++this._seq });
        return;
      }
      return this._motionNow(cmd, n, args);
    }

    // Act at once: terminal / test-harness commands, the immediate model, and
    // the verbs not routed through the move buffers (DATUM, DEFPOS).
    _motionNow(cmd, n, args) {
      if (cmd === 'RAPIDSTOP') { for (const ax of this.axes) { ax.dir = 0; ax.moveTarget = null; ax.next = null; } return; }
      const ax = this.axis(n);
      switch (cmd) {
        case 'FORWARD': case 'REVERSE': case 'MOVE': case 'MOVEABS': this._startMove(ax, cmd, args); break;
        case 'CANCEL': {
          const mode = args.length ? Math.round(args[0]) : 0;
          if (mode !== 1) { ax.dir = 0; ax.moveTarget = null; } // decel to 0, then idle
          if (mode >= 1) ax.next = null;
          if (mode === 2) for (const [k, e] of this.pmove) if (e.axis === ax.num) this.pmove.delete(k);
          break;
        }
        case 'DATUM':
          if (args.length && Math.round(args[0]) === 0) {
            // clears latched axis errors and the motion error
            for (const a of this.axes) { a.axisstatus &= ~LATCHED_BITS; a.faultFollowing = false; }
            ax.axisstatus = 0; this.motionError = 0; this.errorAxis = -1;
          }
          else { ax.homed = 1; ax.mpos = 0; ax.dpos = 0; ax.mtype = MTYPE_IDLE; }
          break;
        case 'DEFPOS': if (args.length) { ax.mpos = args[0]; ax.dpos = args[0]; } break;
        default: break;
      }
    }

    _startMove(ax, cmd, args) {
      switch (cmd) {
        case 'FORWARD': ax.dir = 1; ax.mtype = MTYPE_FORWARD; ax.moveTarget = null; break;
        case 'REVERSE': ax.dir = -1; ax.mtype = MTYPE_REVERSE; ax.moveTarget = null; break;
        case 'MOVE': if (args.length) { ax.moveTarget = ax.dpos + args[0]; ax.dir = Math.sign(args[0]) || 1; ax.mtype = MTYPE_MOVE; } break;
        case 'MOVEABS': if (args.length) { ax.moveTarget = args[0]; ax.dir = Math.sign(args[0] - ax.dpos) || 1; ax.mtype = MTYPE_MOVEABS; } break;
        default: break;
      }
    }

    // Once per servo period: apply the cancels issued since the last one, then
    // load PMOVE moves into MTYPE (axis idle) or NTYPE (NTYPE empty).
    _servoUpdate() {
      const reqs = this._reqs; this._reqs = [];
      for (const r of reqs) {
        const axes = r.axis === -1 ? this.axes : [this.axis(r.axis)];
        for (const ax of axes) {
          if (r.mode !== 1) { ax.dir = 0; ax.moveTarget = null; }
          if (r.mode >= 1) ax.next = null;
          if (r.mode === 2) {
            for (const [k, e] of this.pmove) {
              if (e.axis === ax.num && (this.cancelSamePeriod || e.seq < r.seq)) this.pmove.delete(k);
            }
          }
        }
      }
      const pending = [...this.pmove.entries()].sort((a, b) => a[1].seq - b[1].seq);
      for (const [k, e] of pending) {
        const ax = this.axis(e.axis);
        if (ax.mtype === MTYPE_IDLE && !ax.next) { this._startMove(ax, e.cmd, e.args); this.pmove.delete(k); }
        else if (!ax.next) { ax.next = { cmd: e.cmd, args: e.args }; this.pmove.delete(k); }
      }
    }

    // Live limit bits (4, 5, 9, 10); a move heading into an active limit is
    // cancelled with NTYPE (it decelerates at FASTDEC if set, else DECEL).
    _limits(ax) {
      const p = ax.params;
      const repOk = (lim) => p.REP_DIST === undefined || Math.abs(lim) <= p.REP_DIST;
      const fwdSoft = p.FS_LIMIT !== undefined && repOk(p.FS_LIMIT) && ax.dpos >= p.FS_LIMIT;
      const revSoft = p.RS_LIMIT !== undefined && repOk(p.RS_LIMIT) && ax.dpos <= p.RS_LIMIT;
      const fwdHard = ax.limitHit.fwd && p.FWD_IN !== undefined && p.FWD_IN >= 0;
      const revHard = ax.limitHit.rev && p.REV_IN !== undefined && p.REV_IN >= 0;
      ax.axisstatus = (ax.axisstatus & ~LIMIT_BITS) | (fwdHard ? 16 : 0) | (revHard ? 32 : 0) |
        (fwdSoft ? 512 : 0) | (revSoft ? 1024 : 0);
      const heading = ax.moveTarget != null ? Math.sign(ax.moveTarget - ax.dpos) : ax.dir;
      if ((heading > 0 && (fwdSoft || fwdHard)) || (heading < 0 && (revSoft || revHard))) {
        ax.dir = 0; ax.moveTarget = null; ax.next = null; ax.limitStop = true;
      }
    }

    // Following error against FE_LIMIT (bit 8, latched until DATUM(0)); any
    // AXISSTATUS bit in ERRORMASK is a motion error, which drops the WDOG.
    _errors(ax) {
      const feLimit = ax.params.FE_LIMIT;
      if (feLimit !== undefined && Math.abs(ax.dpos - ax.mpos) > feLimit) ax.axisstatus |= 256;
      const mask = ax.params.ERRORMASK !== undefined ? ax.params.ERRORMASK : DEFAULT_ERRORMASK;
      if ((ax.axisstatus & mask) && !this.motionError) {
        this.motionError = 1; this.errorAxis = ax.num; this.wdog = 0;
      }
    }

    // Test hooks: a following error held on an axis, a hardware limit switch.
    setFollowingError(n, units) { this.axis(n).feInject = +units || 0; }
    setLimitSwitch(n, which, on) { this.axis(n).limitHit[which === 'fwd' ? 'fwd' : 'rev'] = !!on; }

    // ---- EtherCAT / CoE / Modbus stubs (return healthy) ----
    // ETHERCAT(func, slot, [vr...]) — function-code dispatch.
    ethercat(a, rawArgs, proc, rt) {
      const func = Math.round(a[0]);
      if (this.faults.ethercatDrop) { this.ethercatState = 0; }
      if (func === 0) { this.ethercatState = this.faults.ethercatDrop ? 0 : 3; return 1; } // start master -> Op
      if (func === 0x22) { // read state into VR at a[2]
        const vrIdx = a.length >= 3 ? Math.round(a[2]) : null;
        if (vrIdx != null) this.setVr(vrIdx, this.faults.ethercatDrop ? 0 : 3);
        return 1;
      }
      if (func === 0x64) return 1;   // CoE motor-error clear
      if (func === 0x91) return 1;   // PDO / SDO helper
      return 1;
    }
    ethernet(a) { return 1; }
    // CO_READ(slot, addr, index, sub, type, vr) — set vr to an expected value, return success.
    coRead(a, rawArgs) {
      const idx = Math.round(a[2]);   // CoE index
      const sub = Math.round(a[3]);
      const vrIdx = a.length >= 6 ? Math.round(a[5]) : null;
      if (vrIdx != null) {
        if (idx === 0x1018 && sub === 1) this.setVr(vrIdx, 734);      // vendor id
        else if (idx === 0x1018 && sub === 2) this.setVr(vrIdx, 368); // product id
        else this.setVr(vrIdx, 0);
      }
      return 1;
    }
    coWrite() { return 1; }
    command(name, cargs, args, axis, proc) {
      // catch-all for config verbs we accept but don't model
      const NOOP = ['INVERT_IN', 'AIN_CONFIG', 'AOUT_CONFIG', 'DV_IN_CONFIG', 'ENCODER_RATIO',
        'STEP_RATIO', 'FLASHTABLE', 'ATYPE', 'MODBUS', 'MODBUSM', 'GLOBAL', 'TROFF', 'TRON',
        'RESET', 'CLEAR', 'CLEAR_PARAMS', 'AXIS_OFFSET'];
      return NOOP.indexOf(name) >= 0;
    }

    // Modbus master read/write stub — returns success; flow-meter data is
    // synthesized by the plant, so meter reads simply succeed here.
    modbus(a, rawArgs, proc, rt) {
      if (this.faults.meterCommsLoss) return 0;
      return 1;
    }

    timeString() { const s = Math.floor((this.startEpoch + this._simMs) / 1000); const hh = Math.floor(s / 3600) % 24, mm = Math.floor(s / 60) % 60, ss = s % 60; return pad(hh) + ':' + pad(mm) + ':' + pad(ss); }
    dateString() { return '01/01/2025'; }

    // ---- physics step (axes) ----
    step(dtMs, rt) {
      this._simMs = rt ? rt.simTime : (this._simMs || 0) + dtMs;
      const dt = dtMs / 1000;
      if (this.motionModel !== 'immediate') {
        this._servoAccUs += dtMs * 1000;
        const per = this.servoPeriod > 0 ? this.servoPeriod : 1000;
        while (this._servoAccUs >= per) { this._servoAccUs -= per; this._servoUpdate(); }
      }
      for (const ax of this.axes) {
        // External (VFD/analog) axes: the plant owns mspeed; just integrate pos.
        if (this.externalAxes[ax.num]) {
          ax.mpos += (this.rpmAxes[ax.num] ? (ax.mspeed / 60) : ax.mspeed) * dt;
          ax.dpos = ax.mpos;
          continue;
        }
        // Safe-torque-off model: torque requires WDOG (STO energized) AND the
        // servo loop closed (SERVO=1). AXIS_ENABLE is the EtherCAT drive-enable
        // (set during boot bring-up / reset) and is recorded but not gating —
        // on a normal boot INIT closes the loop with SERVO=1 without an explicit
        // per-axis AXIS_ENABLE, and dropping WDOG or SERVO is what removes torque.
        const torque = this.wdog && ax.servo;
        let target;
        if (!torque) {
          target = 0;
          if (Math.abs(ax.mspeed) < 1e-6) { ax.mspeed = 0; if (ax.mtype !== MTYPE_IDLE) ax.mtype = MTYPE_IDLE; ax.dir = 0; ax.next = null; }
        } else if (ax.moveTarget != null) {
          // point move (MOVE/MOVEABS): trapezoidal profile — cruise at SPEED,
          // then decelerate so the axis stops ON target (no overshoot/hunting).
          const remain = ax.moveTarget - ax.dpos;
          const absR = Math.abs(remain);
          if (absR < 0.01 && Math.abs(ax.mspeed) < 0.05) {
            ax.dpos = ax.moveTarget; ax.mspeed = 0; ax.moveTarget = null; ax.dir = 0; ax.mtype = MTYPE_IDLE; target = 0;
          } else {
            const vStop = Math.sqrt(2 * (ax.decel || 1000) * absR); // speed that still stops in `remain`
            target = Math.sign(remain) * Math.min(ax.sp, vStop);
          }
        } else {
          target = ax.dir * ax.sp;
        }
        // ramp mspeed toward target
        let rate = (Math.abs(target) > Math.abs(ax.mspeed) ? ax.accel : ax.decel) || 1000;
        if (ax.limitStop && ax.params.FASTDEC > 0 && Math.abs(target) < Math.abs(ax.mspeed)) rate = ax.params.FASTDEC;
        const dv = rate * dt;
        if (ax.mspeed < target) ax.mspeed = Math.min(target, ax.mspeed + dv);
        else if (ax.mspeed > target) ax.mspeed = Math.max(target, ax.mspeed - dv);
        // settle to idle when stopped & not commanded
        if (ax.dir === 0 && ax.moveTarget == null && Math.abs(ax.mspeed) < 1e-3) { ax.mspeed = 0; if (torque || ax.mtype !== MTYPE_IDLE) ax.mtype = MTYPE_IDLE; ax.limitStop = false; }
        // integrate the demand position. Rotary (rpm) axes advance in revs
        // (mspeed/60); linear axes (traverse, nip) advance mspeed*dt (units/sec).
        ax.dpos += (this.rpmAxes[ax.num] ? (ax.mspeed / 60) : ax.mspeed) * dt;
        ax.mpos = ax.dpos - ax.feInject;
        // the current move has ended: the NTYPE move starts
        if (torque && ax.mtype === MTYPE_IDLE && ax.next) { const nx = ax.next; ax.next = null; this._startMove(ax, nx.cmd, nx.args); }
        this._limits(ax);
        this._errors(ax);
      }
    }

    // Fault injection helpers (called by UI)
    setFault(name, on) { this.faults[name] = !!on; }
    pressEstop(pressed) { this.estopLine = pressed ? 0 : 1; }
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  TrioMachine.MTYPE = { IDLE: MTYPE_IDLE, MOVE: MTYPE_MOVE, MOVEABS: MTYPE_MOVEABS, FORWARD: MTYPE_FORWARD, REVERSE: MTYPE_REVERSE };
  return TrioMachine;
});
