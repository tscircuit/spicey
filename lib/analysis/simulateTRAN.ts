import { EPS } from "../constants/EPS"
import { VT_300K } from "../constants/physics"
import { solveReal } from "../math/solveReal"
import type { ParsedCircuit } from "../parsing/parseNetlist"
import { stampAdmittanceReal } from "../stamping/stampAdmittanceReal"
import { stampCurrentReal } from "../stamping/stampCurrentReal"
import { stampVoltageSourceReal } from "../stamping/stampVoltageSourceReal"

const DIODE_GMIN = 1e-12
const NR_MAX_ITER = 50
const NR_TOL = 1e-6

type SimStep = {
  t: number
  record: boolean
  isBreakpoint: boolean
}

/**
 * SPICE pnjlim diode junction voltage limiter to ensure Newton-Raphson
 * convergence without exponential overflow.
 */
function pnjlim(vnew: number, vold: number, vt: number, vcrit: number): number {
  if (vnew > vcrit && Math.abs(vnew - vold) > 2 * vt) {
    if (vold > 0) {
      const arg = 1 + (vnew - vold) / vt
      if (arg > 0) return vold + vt * Math.log(arg)
      return vcrit
    }
    return vt * Math.log(vnew / vt)
  }
  return vnew
}

/**
 * Compute a stable timestep and number of steps for the transient analysis.
 * - If a non-zero dt is provided, use that.
 * - Otherwise, default to 1000 steps across the stop time.
 */
function computeEffectiveTimeStep(dtRequested: number, tstop: number) {
  const dtEff = dtRequested > EPS ? dtRequested : Math.max(tstop / 1000, EPS)
  const steps = Math.max(1, Math.ceil(tstop / Math.max(dtEff, EPS)))
  const dt = steps > 0 ? tstop / steps : tstop
  return { dt, steps }
}

/**
 * Build the internal simulation schedule. When a PULSE source has switching
 * phases faster than the requested `.tran` step, insert exact pulse edge
 * breakpoints and internal substeps so switching converters do not alias.
 */
function buildSimulationSchedule(
  ckt: ParsedCircuit,
  dt: number,
  steps: number,
  tstop: number,
): { schedule: SimStep[]; usesSubstepping: boolean } {
  const pulseSources = ckt.V.flatMap((vs) =>
    vs.pulse && Number.isFinite(vs.pulse.period) && vs.pulse.period > EPS
      ? [vs.pulse]
      : [],
  )

  let minPulsePhase = Number.POSITIVE_INFINITY
  for (const p of pulseSources) {
    const offDuration = Math.max(p.period - p.tr - p.ton - p.tf, 0)
    if (p.ton > EPS) minPulsePhase = Math.min(minPulsePhase, p.ton)
    if (offDuration > EPS) minPulsePhase = Math.min(minPulsePhase, offDuration)
  }

  // Only engage internal breakpoint sub-stepping when the requested .tran
  // timestep cannot resolve the pulse phases cleanly (avoids changing output
  // sampling for circuits already simulated with a fine .tran timestep).
  const needsSubstepping =
    Number.isFinite(minPulsePhase) && dt > minPulsePhase / 8

  if (!needsSubstepping) {
    const schedule: SimStep[] = []
    for (let step = 0; step <= steps; step++) {
      schedule.push({ t: step * dt, record: true, isBreakpoint: step === 0 })
    }
    return { schedule, usesSubstepping: false }
  }

  // Record pulse phase-end breakpoints in addition to .tran grid points when
  // the requested .tran step is at least as wide as a switching phase.
  const recordPulsePhaseEnds = dt >= minPulsePhase

  const events = new Map<number, { record: boolean; isBreakpoint: boolean }>()
  const addEvent = (t: number, record: boolean, isBreakpoint: boolean) => {
    if (t < 0 || t > tstop + 1e-12) return
    const clamped = Math.min(Math.max(t, 0), tstop)
    const key = Math.round(clamped * 1e12)
    const prev = events.get(key)
    if (prev) {
      prev.record = prev.record || record
      prev.isBreakpoint = prev.isBreakpoint || isBreakpoint
    } else {
      events.set(key, { record, isBreakpoint })
    }
  }

  for (let step = 0; step <= steps; step++) {
    addEvent(step * dt, true, step === 0)
  }

  for (const p of pulseSources) {
    const maxCycles = Math.min(
      p.ncycles,
      Math.ceil((tstop - p.td) / p.period) + 1,
    )
    for (let k = 0; k < maxCycles; k++) {
      const base = p.td + k * p.period
      if (base > tstop) break
      addEvent(base, false, true)
      addEvent(base + p.tr, false, true)
      addEvent(base + p.tr + p.ton, recordPulsePhaseEnds, true)
      addEvent(base + p.tr + p.ton + p.tf, false, true)
    }
  }

  const sortedEvents = Array.from(events.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([key, meta]) => ({ t: key / 1e12, ...meta }))

  const maxSubDt = Math.min(dt, Math.max(minPulsePhase / 8, tstop / 5000))
  const schedule: SimStep[] = []
  for (let i = 0; i < sortedEvents.length; i++) {
    const curr = sortedEvents[i]!
    if (i === 0) {
      schedule.push(curr)
      continue
    }
    const prev = sortedEvents[i - 1]!
    const span = curr.t - prev.t
    if (span <= 1e-13) continue
    const nSub = Math.max(1, Math.ceil(span / maxSubDt))
    for (let s = 1; s < nSub; s++) {
      schedule.push({
        t: prev.t + (span * s) / nSub,
        record: false,
        isBreakpoint: false,
      })
    }
    schedule.push(curr)
  }

  return { schedule, usesSubstepping: true }
}

/**
 * Stamps all elements (R, C, L, switches, voltage sources, diodes) into A and b
 * for the given time t and Newton iteration.
 */
function stampAllElementsAtTime(
  A: number[][],
  b: number[],
  ckt: ParsedCircuit,
  t: number,
  dt: number,
  vdCur: number[],
  useTrapezoidal: boolean,
  cIPrev: number[],
  lVPrev: number[],
) {
  // Resistors (conductance to ground and between nodes)
  for (const r of ckt.R) {
    const G = 1 / r.R
    stampAdmittanceReal(A, ckt.nodes, r.n1, r.n2, G)
  }

  // Capacitors via companion model (Trapezoidal or Backward Euler)
  for (let ci = 0; ci < ckt.C.length; ci++) {
    const c = ckt.C[ci]!
    if (useTrapezoidal) {
      const Gc = (2 * c.C) / Math.max(dt, EPS)
      stampAdmittanceReal(A, ckt.nodes, c.n1, c.n2, Gc)
      const Ieq = -Gc * c.vPrev - (cIPrev[ci] ?? 0)
      stampCurrentReal(b, ckt.nodes, c.n1, c.n2, Ieq)
    } else {
      const Gc = c.C / Math.max(dt, EPS)
      stampAdmittanceReal(A, ckt.nodes, c.n1, c.n2, Gc)
      const Ieq = -Gc * c.vPrev
      stampCurrentReal(b, ckt.nodes, c.n1, c.n2, Ieq)
    }
  }

  // Inductors via Norton companion model (Trapezoidal or Backward Euler)
  for (let li = 0; li < ckt.L.length; li++) {
    const l = ckt.L[li]!
    if (useTrapezoidal) {
      const Gl = Math.max(dt, EPS) / (2 * l.L)
      stampAdmittanceReal(A, ckt.nodes, l.n1, l.n2, Gl)
      stampCurrentReal(
        b,
        ckt.nodes,
        l.n1,
        l.n2,
        l.iPrev + Gl * (lVPrev[li] ?? 0),
      )
    } else {
      const Gl = Math.max(dt, EPS) / l.L
      stampAdmittanceReal(A, ckt.nodes, l.n1, l.n2, Gl)
      stampCurrentReal(b, ckt.nodes, l.n1, l.n2, l.iPrev)
    }
  }

  // Voltage-controlled switches as conductances based on last state
  for (const sw of ckt.S) {
    const model = sw.model
    if (!model) continue
    const Rvalue = sw.isOn ? model.Ron : model.Roff
    const Rclamped = Math.max(Math.abs(Rvalue), EPS)
    const G = 1 / Rclamped
    stampAdmittanceReal(A, ckt.nodes, sw.n1, sw.n2, G)
  }

  // Independent voltage sources (DC or waveform)
  for (const vs of ckt.V) {
    const Vt = vs.waveform ? vs.waveform(t) : vs.dc || 0
    stampVoltageSourceReal(A, b, ckt.nodes, vs, Vt)
  }

  // Diodes (Shockley model) using companion linearization for Newton step
  for (let di = 0; di < ckt.D.length; di++) {
    const d = ckt.D[di]!
    const model = d.model
    if (!model) continue

    const { nPlus, nMinus } = d
    const vThermal = model.N * VT_300K
    const vd = vdCur[di] ?? d.vdPrev

    const expArg = Math.min(Math.max(vd / vThermal, -40), 80)
    const expVal = Math.exp(expArg)
    const id = model.Is * (expVal - 1) + DIODE_GMIN * vd
    const gd = (model.Is / vThermal) * expVal + DIODE_GMIN
    const ieq = id - gd * vd

    stampAdmittanceReal(A, ckt.nodes, nPlus, nMinus, gd)
    stampCurrentReal(b, ckt.nodes, nPlus, nMinus, ieq)
  }
}

/**
 * Update switch states based on the latest solution vector.
 * Returns true if any switch changed state (causing another NR iteration).
 */
function updateSwitchStatesFromSolution(ckt: ParsedCircuit, x: number[]) {
  let switched = false
  for (const sw of ckt.S) {
    const model = sw.model
    if (!model) continue
    const vp = sw.ncPos === 0 ? 0 : (x[sw.ncPos - 1] ?? 0)
    const vn = sw.ncNeg === 0 ? 0 : (x[sw.ncNeg - 1] ?? 0)
    const vctrl = vp - vn
    let nextState = sw.isOn
    if (sw.isOn) {
      const shouldTurnOff =
        model.Voff === model.Von ? vctrl <= model.Voff : vctrl < model.Voff
      if (shouldTurnOff) nextState = false
    } else if (vctrl > model.Von) {
      nextState = true
    }
    if (nextState !== sw.isOn) {
      sw.isOn = nextState
      switched = true
    }
  }
  return switched
}

function simulateTRAN(ckt: ParsedCircuit) {
  if (!ckt.analyses.tran) return null
  const { dt: dtRequested, tstop } = ckt.analyses.tran
  const { dt: nominalDt, steps } = computeEffectiveTimeStep(dtRequested, tstop)
  const { schedule, usesSubstepping } = buildSimulationSchedule(
    ckt,
    nominalDt,
    steps,
    tstop,
  )

  const nNodeVars = ckt.nodes.count() - 1
  const nVsrc = ckt.V.length
  const Nvar = nNodeVars + nVsrc

  const times: number[] = []
  const nodeVoltages: Record<string, number[]> = {}
  ckt.nodes.rev.forEach((name, id) => {
    if (id !== 0) nodeVoltages[name] = []
  })
  const elementCurrents: Record<string, number[]> = {}

  const cIPrev = ckt.C.map(() => 0)
  const lVPrev = ckt.L.map(() => 0)
  let prevWasBreakpoint = true
  let xPrev = new Array(Nvar).fill(0)

  for (let stepIdx = 0; stepIdx < schedule.length; stepIdx++) {
    const { t, record, isBreakpoint } = schedule[stepIdx]!
    const dt =
      stepIdx === 0
        ? usesSubstepping
          ? 1e-9
          : nominalDt
        : t - schedule[stepIdx - 1]!.t
    const useTrapezoidal = usesSubstepping && stepIdx > 0 && !prevWasBreakpoint

    let x = xPrev.slice()
    const vdCur = ckt.D.map((d) => d.vdPrev)
    let stepHadSwitchTransition = false

    for (let iter = 0; iter < NR_MAX_ITER; iter++) {
      const A = Array.from({ length: Nvar }, () => new Array(Nvar).fill(0))
      const b = new Array(Nvar).fill(0)

      stampAllElementsAtTime(
        A,
        b,
        ckt,
        t,
        dt,
        vdCur,
        useTrapezoidal,
        cIPrev,
        lVPrev,
      )

      const xNew = solveReal(A, b)
      const switched = updateSwitchStatesFromSolution(ckt, xNew)
      if (switched) stepHadSwitchTransition = true

      let diodeConverged = true
      if (ckt.D.length > 0) {
        for (let di = 0; di < ckt.D.length; di++) {
          const d = ckt.D[di]!
          if (!d.model) continue
          const vThermal = d.model.N * VT_300K
          const vcrit =
            vThermal * Math.log(vThermal / (Math.SQRT2 * d.model.Is))
          const vp = d.nPlus === 0 ? 0 : (xNew[d.nPlus - 1] ?? 0)
          const vn = d.nMinus === 0 ? 0 : (xNew[d.nMinus - 1] ?? 0)
          const vdRaw = vp - vn
          const vdLim = pnjlim(vdRaw, vdCur[di]!, vThermal, vcrit)
          if (
            Math.abs(vdLim - vdCur[di]!) > NR_TOL ||
            Math.abs(vdRaw - vdLim) > NR_TOL
          ) {
            diodeConverged = false
          }
          vdCur[di] = vdLim
        }
      }

      let maxDiff = 0
      if (ckt.D.length > 0) {
        for (let i = 0; i < Nvar; i++) {
          const diff = Math.abs((xNew[i] ?? 0) - (x[i] ?? 0))
          if (diff > maxDiff) maxDiff = diff
        }
      }

      x = xNew
      if (!switched && diodeConverged && maxDiff <= NR_TOL) break
    }

    xPrev = x

    if (record) {
      times.push(t)
      for (let id = 1; id < ckt.nodes.count(); id++) {
        const idx = id - 1
        const nodeName = ckt.nodes.rev[id]
        if (!nodeName) continue
        const series = nodeVoltages[nodeName]
        if (!series) continue
        series.push(x[idx] ?? 0)
      }

      for (const r of ckt.R) {
        const v1 = r.n1 === 0 ? 0 : (x[r.n1 - 1] ?? 0)
        const v2 = r.n2 === 0 ? 0 : (x[r.n2 - 1] ?? 0)
        const i = (v1 - v2) / r.R
        ;(elementCurrents[r.name] ||= []).push(i)
      }
      for (let ci = 0; ci < ckt.C.length; ci++) {
        const c = ckt.C[ci]!
        const v1 = c.n1 === 0 ? 0 : (x[c.n1 - 1] ?? 0)
        const v2 = c.n2 === 0 ? 0 : (x[c.n2 - 1] ?? 0)
        const i = useTrapezoidal
          ? ((2 * c.C) / Math.max(dt, EPS)) * (v1 - v2 - c.vPrev) -
            (cIPrev[ci] ?? 0)
          : (c.C * (v1 - v2 - c.vPrev)) / Math.max(dt, EPS)
        ;(elementCurrents[c.name] ||= []).push(i)
      }
      for (let li = 0; li < ckt.L.length; li++) {
        const l = ckt.L[li]!
        const v1 = l.n1 === 0 ? 0 : (x[l.n1 - 1] ?? 0)
        const v2 = l.n2 === 0 ? 0 : (x[l.n2 - 1] ?? 0)
        const vNow = v1 - v2
        const i = useTrapezoidal
          ? l.iPrev +
            (Math.max(dt, EPS) / (2 * l.L)) * (vNow + (lVPrev[li] ?? 0))
          : (Math.max(dt, EPS) / l.L) * vNow + l.iPrev
        ;(elementCurrents[l.name] ||= []).push(i)
      }
      for (const vs of ckt.V) {
        const i = x[vs.index] ?? 0
        ;(elementCurrents[vs.name] ||= []).push(i)
      }
      for (const sw of ckt.S) {
        const model = sw.model
        if (!model) continue
        const v1 = sw.n1 === 0 ? 0 : (x[sw.n1 - 1] ?? 0)
        const v2 = sw.n2 === 0 ? 0 : (x[sw.n2 - 1] ?? 0)
        const Rvalue = sw.isOn ? model.Ron : model.Roff
        const Rclamped = Math.max(Math.abs(Rvalue), EPS)
        const i = (v1 - v2) / Rclamped
        ;(elementCurrents[sw.name] ||= []).push(i)
      }

      // Diode current calculation
      for (let di = 0; di < ckt.D.length; di++) {
        const d = ckt.D[di]!
        if (!d.model) continue
        const { model } = d
        const vd = vdCur[di] ?? 0
        const vThermal = model.N * VT_300K
        const expArg = Math.min(Math.max(vd / vThermal, -40), 80)
        const id = model.Is * (Math.exp(expArg) - 1) + DIODE_GMIN * vd
        ;(elementCurrents[d.name] ||= []).push(id)
      }
    }

    if (!usesSubstepping || stepIdx > 0) {
      for (let ci = 0; ci < ckt.C.length; ci++) {
        const c = ckt.C[ci]!
        const v1 = c.n1 === 0 ? 0 : (x[c.n1 - 1] ?? 0)
        const v2 = c.n2 === 0 ? 0 : (x[c.n2 - 1] ?? 0)
        const vNow = v1 - v2
        if (useTrapezoidal) {
          cIPrev[ci] =
            ((2 * c.C) / Math.max(dt, EPS)) * (vNow - c.vPrev) -
            (cIPrev[ci] ?? 0)
        } else {
          cIPrev[ci] = (c.C * (vNow - c.vPrev)) / Math.max(dt, EPS)
        }
        c.vPrev = vNow
      }
      for (let li = 0; li < ckt.L.length; li++) {
        const l = ckt.L[li]!
        const v1 = l.n1 === 0 ? 0 : (x[l.n1 - 1] ?? 0)
        const v2 = l.n2 === 0 ? 0 : (x[l.n2 - 1] ?? 0)
        const vNow = v1 - v2
        if (useTrapezoidal) {
          l.iPrev =
            l.iPrev +
            (Math.max(dt, EPS) / (2 * l.L)) * (vNow + (lVPrev[li] ?? 0))
        } else {
          l.iPrev = (Math.max(dt, EPS) / l.L) * vNow + l.iPrev
        }
        lVPrev[li] = vNow
      }
    }

    for (let di = 0; di < ckt.D.length; di++) {
      ckt.D[di]!.vdPrev = vdCur[di]!
    }
    prevWasBreakpoint = isBreakpoint || stepHadSwitchTransition
  }

  if (ckt.probes.tran.length > 0) {
    const probedVoltages: Record<string, number[]> = {}
    const upperProbes = ckt.probes.tran.map((p) => p.toUpperCase())
    for (const nodeName in nodeVoltages) {
      if (upperProbes.includes(nodeName.toUpperCase())) {
        probedVoltages[nodeName] = nodeVoltages[nodeName]!
      }
    }
    return { times, nodeVoltages: probedVoltages, elementCurrents }
  }

  return { times, nodeVoltages, elementCurrents }
}

export { simulateTRAN }
