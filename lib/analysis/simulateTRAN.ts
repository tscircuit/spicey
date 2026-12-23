import { EPS } from "../constants/EPS"
import { VT_300K } from "../constants/physics"
import {
  factorReal,
  type RealFactorization,
  solveFactoredReal,
} from "../math/solveReal"
import { solveReal } from "../math/solveReal"
import type { ParsedCircuit } from "../parsing/parseNetlist"
import { stampAdmittanceReal } from "../stamping/stampAdmittanceReal"
import { stampCurrentReal } from "../stamping/stampCurrentReal"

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
 * Stamps the system matrix A for R, C, L, switches, voltage sources and
 * diodes at the given timestep and Newton iteration. The right-hand side b is
 * stamped separately by {@link stampRhsAtTime} so that A can be factored once
 * and reused while it stays unchanged.
 */
function stampMatrixAtTime(
  A: number[][],
  ckt: ParsedCircuit,
  dt: number,
  x: number[],
  iter: number,
) {
  // Resistors (conductance to ground and between nodes)
  for (const r of ckt.R) {
    const G = 1 / r.R
    stampAdmittanceReal(A, ckt.nodes, r.n1, r.n2, G)
  }

  // Capacitors via Thevenin companion: Gc
  for (const c of ckt.C) {
    const Gc = c.C / Math.max(dt, EPS)
    stampAdmittanceReal(A, ckt.nodes, c.n1, c.n2, Gc)
  }

  // Inductors via Norton companion: Gl
  for (const l of ckt.L) {
    const Gl = Math.max(dt, EPS) / l.L
    stampAdmittanceReal(A, ckt.nodes, l.n1, l.n2, Gl)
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

  // Independent voltage sources (branch equations in A)
  for (const vs of ckt.V) {
    const i1 = ckt.nodes.matrixIndexOfNode(vs.n1)
    const i2 = ckt.nodes.matrixIndexOfNode(vs.n2)
    const j = vs.index
    if (i1 >= 0) {
      const row1 = A[i1]
      if (!row1)
        throw new Error("Matrix row missing while stamping voltage source")
      row1[j] = (row1[j] ?? 0) + 1
    }
    if (i2 >= 0) {
      const row2 = A[i2]
      if (!row2)
        throw new Error("Matrix row missing while stamping voltage source")
      row2[j] = (row2[j] ?? 0) - 1
    }
    const branchRow = A[j]
    if (!branchRow)
      throw new Error("Branch row missing while stamping voltage source")
    if (i1 >= 0) branchRow[i1] = (branchRow[i1] ?? 0) + 1
    if (i2 >= 0) branchRow[i2] = (branchRow[i2] ?? 0) - 1
  }

  // Diodes (Shockley model) using companion linearization for Newton step
  for (const d of ckt.D) {
    const model = d.model
    if (!model) continue

    const { nPlus, nMinus } = d

    const vp_idx = ckt.nodes.matrixIndexOfNode(nPlus)
    const vn_idx = ckt.nodes.matrixIndexOfNode(nMinus)

    const v_plus_prev_iter = nPlus === 0 ? 0 : (x[vp_idx] ?? 0)
    const v_minus_prev_iter = nMinus === 0 ? 0 : (x[vn_idx] ?? 0)
    const vd_prev_iter = v_plus_prev_iter - v_minus_prev_iter

    const vd = iter === 0 ? d.vdPrev : vd_prev_iter

    // Diode equation with Shockley model, using companion model for NR
    const v_thermal = model.N * VT_300K
    let vd_limited = vd
    if (vd > 0.8) vd_limited = 0.8 // prevent overflow
    if (vd < -1.0) vd_limited = -1.0 // limit reverse voltage

    const exp_val = Math.exp(vd_limited / v_thermal)
    const gd = Math.max((model.Is / v_thermal) * exp_val, 1e-12)

    stampAdmittanceReal(A, ckt.nodes, nPlus, nMinus, gd)
  }
}

/**
 * Stamps the right-hand side b at time t. The order of elements matches the
 * original combined stamping pass (C, L, V, D) so every floating point
 * addition happens in the same order.
 */
function stampRhsAtTime(
  b: number[],
  ckt: ParsedCircuit,
  t: number,
  dt: number,
  x: number[],
  iter: number,
) {
  // Capacitors via Thevenin companion: Ieq
  for (const c of ckt.C) {
    const Gc = c.C / Math.max(dt, EPS)
    const Ieq = -Gc * c.vPrev
    stampCurrentReal(b, ckt.nodes, c.n1, c.n2, Ieq)
  }

  // Inductors via Norton companion: current source
  for (const l of ckt.L) {
    stampCurrentReal(b, ckt.nodes, l.n1, l.n2, l.iPrev)
  }

  // Independent voltage sources (DC or waveform)
  for (const vs of ckt.V) {
    const Vt = vs.waveform ? vs.waveform(t) : vs.dc || 0
    b[vs.index] = (b[vs.index] ?? 0) + Vt
  }

  // Diodes (Shockley model) companion current source
  for (const d of ckt.D) {
    const model = d.model
    if (!model) continue

    const { nPlus, nMinus } = d

    const vp_idx = ckt.nodes.matrixIndexOfNode(nPlus)
    const vn_idx = ckt.nodes.matrixIndexOfNode(nMinus)

    const v_plus_prev_iter = nPlus === 0 ? 0 : (x[vp_idx] ?? 0)
    const v_minus_prev_iter = nMinus === 0 ? 0 : (x[vn_idx] ?? 0)
    const vd_prev_iter = v_plus_prev_iter - v_minus_prev_iter

    const vd = iter === 0 ? d.vdPrev : vd_prev_iter

    // Diode equation with Shockley model, using companion model for NR
    const v_thermal = model.N * VT_300K
    let vd_limited = vd
    if (vd > 0.8) vd_limited = 0.8 // prevent overflow
    if (vd < -1.0) vd_limited = -1.0 // limit reverse voltage

    const exp_val = Math.exp(vd_limited / v_thermal)
    const id = model.Is * (exp_val - 1)
    const gd = Math.max((model.Is / v_thermal) * exp_val, 1e-12)

    const ieq = id - gd * vd_limited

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
      if (vctrl < model.Voff) nextState = false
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
  const { dt, steps } = computeEffectiveTimeStep(dtRequested, tstop)

  const nNodeVars = ckt.nodes.count() - 1
  const nVsrc = ckt.V.length
  const Nvar = nNodeVars + nVsrc
  const hasDiodes = ckt.D.length > 0

  const times: number[] = []
  const nodeVoltages: Record<string, number[]> = {}
  ckt.nodes.rev.forEach((name, id) => {
    if (id !== 0) nodeVoltages[name] = []
  })
  const elementCurrents: Record<string, number[]> = {}

  // The system matrix only depends on the companion conductances and the
  // switch/diode states. For linear circuits it is identical on every step,
  // so its LU factorization is computed once and reused instead of
  // eliminating the full matrix again. The factor is rebuilt whenever the
  // switch/diode state changes the matrix.
  let cachedFactor: RealFactorization | null = null
  let cachedMatrix: number[][] | null = null
  let matrixDirty = true

  let t = 0
  for (let step = 0; step <= steps; step++, t = step * dt) {
    times.push(t)
    let x = new Array(Nvar).fill(0)

    if (hasDiodes) {
      // Diode linearization changes the matrix on every Newton iteration, so
      // solve each iteration from scratch like before.
      for (let iter = 0; iter < 20; iter++) {
        const A = Array.from({ length: Nvar }, () => new Array(Nvar).fill(0))
        const b = new Array(Nvar).fill(0)
        stampMatrixAtTime(A, ckt, dt, x, iter)
        stampRhsAtTime(b, ckt, t, dt, x, iter)
        x = solveReal(A, b)
        const switched = updateSwitchStatesFromSolution(ckt, x)
        if (!switched) break
        if (iter === 19) break
      }
    } else {
      for (let iter = 0; iter < 20; iter++) {
        const b = new Array(Nvar).fill(0)

        if (!cachedFactor || matrixDirty) {
          const A = Array.from({ length: Nvar }, () => new Array(Nvar).fill(0))
          stampMatrixAtTime(A, ckt, dt, x, iter)
          cachedFactor = factorReal(A)
          cachedMatrix = A
          matrixDirty = false
        }

        stampRhsAtTime(b, ckt, t, dt, x, iter)
        x = solveFactoredReal(cachedFactor, b, cachedMatrix ?? undefined)

        const switched = updateSwitchStatesFromSolution(ckt, x)
        if (switched) matrixDirty = true
        if (!switched) break
        if (iter === 19) break
      }
    }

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
    for (const c of ckt.C) {
      const v1 = c.n1 === 0 ? 0 : (x[c.n1 - 1] ?? 0)
      const v2 = c.n2 === 0 ? 0 : (x[c.n2 - 1] ?? 0)
      const i = (c.C * (v1 - v2 - c.vPrev)) / Math.max(dt, EPS)
      ;(elementCurrents[c.name] ||= []).push(i)
    }
    for (const l of ckt.L) {
      const v1 = l.n1 === 0 ? 0 : (x[l.n1 - 1] ?? 0)
      const v2 = l.n2 === 0 ? 0 : (x[l.n2 - 1] ?? 0)
      const Gl = Math.max(dt, EPS) / l.L
      const i = Gl * (v1 - v2) + l.iPrev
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
    for (const d of ckt.D) {
      if (!d.model) continue
      const { nPlus, nMinus, model } = d
      const v1 = nPlus === 0 ? 0 : (x[nPlus - 1] ?? 0)
      const v2 = nMinus === 0 ? 0 : (x[nMinus - 1] ?? 0)
      const vd = v1 - v2

      const v_thermal = model.N * VT_300K
      const exp_val = Math.exp(vd / v_thermal)
      const id = model.Is * (exp_val - 1)
      ;(elementCurrents[d.name] ||= []).push(id)
    }

    for (const c of ckt.C) {
      const v1 = c.n1 === 0 ? 0 : (x[c.n1 - 1] ?? 0)
      const v2 = c.n2 === 0 ? 0 : (x[c.n2 - 1] ?? 0)
      c.vPrev = v1 - v2
    }
    for (const l of ckt.L) {
      const v1 = l.n1 === 0 ? 0 : (x[l.n1 - 1] ?? 0)
      const v2 = l.n2 === 0 ? 0 : (x[l.n2 - 1] ?? 0)
      const Gl = Math.max(dt, EPS) / l.L
      l.iPrev = Gl * (v1 - v2) + l.iPrev
    }

    for (const d of ckt.D) {
      const v1 = d.nPlus === 0 ? 0 : (x[d.nPlus - 1] ?? 0)
      const v2 = d.nMinus === 0 ? 0 : (x[d.nMinus - 1] ?? 0)
      d.vdPrev = v1 - v2
    }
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
