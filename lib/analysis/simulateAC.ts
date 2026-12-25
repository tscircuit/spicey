import { EPS } from "../constants/EPS"
import { Complex } from "../math/Complex"
import { solveComplex } from "../math/solveComplex"
import { solveReal } from "../math/solveReal"
import type { ParsedCircuit } from "../parsing/parseNetlist"
import { stampAdmittanceComplex } from "../stamping/stampAdmittanceComplex"
import { stampAdmittanceReal } from "../stamping/stampAdmittanceReal"
import { stampTransconductanceComplex } from "../stamping/stampTransconductanceComplex"
import { stampVoltageSourceComplex } from "../stamping/stampVoltageSourceComplex"
import { stampVoltageSourceReal } from "../stamping/stampVoltageSourceReal"
import {
  type BjtEvalResult,
  evaluateBjt,
  evaluateMosfet,
  type MosfetEvalResult,
  stampBjtReal,
  stampMosfetReal,
} from "../stamping/transistor-models"
import { logspace } from "../utils/logspace"

interface TransistorSmallSignal {
  mosfets: MosfetEvalResult[]
  bjts: BjtEvalResult[]
}

function solveDcOperatingPoint(
  ckt: ParsedCircuit,
  Nvar: number,
): TransistorSmallSignal {
  let x = new Array(Nvar).fill(0)
  const bjtJunctionState = ckt.Q.map(() => ({ vbe: 0, vbc: 0 }))

  for (let iter = 0; iter < 60; iter++) {
    const A = Array.from({ length: Nvar }, () => new Array(Nvar).fill(0))
    const b = new Array(Nvar).fill(0)

    for (const r of ckt.R) {
      stampAdmittanceReal(A, ckt.nodes, r.n1, r.n2, 1 / r.R)
    }
    // Inductors act as DC shorts at the operating point
    for (const l of ckt.L) {
      stampAdmittanceReal(A, ckt.nodes, l.n1, l.n2, 1e9)
    }
    for (const vs of ckt.V) {
      stampVoltageSourceReal(A, b, ckt.nodes, vs, vs.dc || 0)
    }
    for (const m of ckt.M) {
      const vd = m.nd === 0 ? 0 : (x[m.nd - 1] ?? 0)
      const vg = m.ng === 0 ? 0 : (x[m.ng - 1] ?? 0)
      const vs = m.ns === 0 ? 0 : (x[m.ns - 1] ?? 0)
      stampMosfetReal(A, b, ckt.nodes, m, vd, vg, vs)
    }
    for (let i = 0; i < ckt.Q.length; i++) {
      const q = ckt.Q[i]!
      const state = bjtJunctionState[i]!
      const vc = q.nc === 0 ? 0 : (x[q.nc - 1] ?? 0)
      const vb = q.nb === 0 ? 0 : (x[q.nb - 1] ?? 0)
      const ve = q.ne === 0 ? 0 : (x[q.ne - 1] ?? 0)
      const ev = stampBjtReal(
        A,
        b,
        ckt.nodes,
        q,
        vc,
        vb,
        ve,
        state.vbe,
        state.vbc,
        iter > 0,
      )
      state.vbe = ev.vbe
      state.vbc = ev.vbc
    }

    const xNext = solveReal(A, b)
    let maxDelta = 0
    for (let k = 0; k < Nvar; k++) {
      const delta = Math.abs((xNext[k] ?? 0) - (x[k] ?? 0))
      if (delta > maxDelta) maxDelta = delta
    }
    x = xNext
    if (iter > 0 && maxDelta < 1e-8) break
  }

  const mosfets = ckt.M.map((m) => {
    const vd = m.nd === 0 ? 0 : (x[m.nd - 1] ?? 0)
    const vg = m.ng === 0 ? 0 : (x[m.ng - 1] ?? 0)
    const vs = m.ns === 0 ? 0 : (x[m.ns - 1] ?? 0)
    return evaluateMosfet(m, vd, vg, vs)
  })

  const bjts = ckt.Q.map((q, i) => {
    const state = bjtJunctionState[i]!
    const vc = q.nc === 0 ? 0 : (x[q.nc - 1] ?? 0)
    const vb = q.nb === 0 ? 0 : (x[q.nb - 1] ?? 0)
    const ve = q.ne === 0 ? 0 : (x[q.ne - 1] ?? 0)
    return evaluateBjt(q, vc, vb, ve, state.vbe, state.vbc, false)
  })

  return { mosfets, bjts }
}

function buildFrequencyArray(params: {
  mode: "dec" | "lin"
  N: number
  f1: number
  f2: number
}) {
  const { mode, N, f1, f2 } = params
  if (mode === "dec") return logspace(f1, f2, N)
  const arr: number[] = []
  const npts = Math.max(2, N)
  const step = (f2 - f1) / (npts - 1)
  for (let i = 0; i < npts; i++) arr.push(f1 + i * step)
  return arr
}

function buildLinearSystemForAC(
  ckt: ParsedCircuit,
  f: number,
  Nvar: number,
  smallSignal: TransistorSmallSignal | null,
): { A: Complex[][]; b: Complex[] } {
  const A = Array.from({ length: Nvar }, () =>
    Array.from({ length: Nvar }, () => Complex.from(0, 0)),
  )
  const b = Array.from({ length: Nvar }, () => Complex.from(0, 0))

  const twoPi = 2 * Math.PI

  for (const r of ckt.R) {
    if (r.R <= 0) throw new Error(`R ${r.name} must be > 0`)
    const Y = Complex.from(1 / r.R, 0)
    stampAdmittanceComplex(A, ckt.nodes, r.n1, r.n2, Y)
  }

  for (const c of ckt.C) {
    const Y = Complex.from(0, twoPi * f * c.C)
    stampAdmittanceComplex(A, ckt.nodes, c.n1, c.n2, Y)
  }

  for (const l of ckt.L) {
    const denom = Complex.from(0, twoPi * f * l.L)
    const Y =
      denom.abs() < EPS ? Complex.from(0, 0) : Complex.from(1, 0).div(denom)
    stampAdmittanceComplex(A, ckt.nodes, l.n1, l.n2, Y)
  }

  for (const vs of ckt.V) {
    const Vph = Complex.fromPolar(vs.acMag || 0, vs.acPhaseDeg || 0)
    stampVoltageSourceComplex(A, b, ckt.nodes, vs, Vph)
  }

  if (smallSignal) {
    for (let i = 0; i < ckt.M.length; i++) {
      const m = ckt.M[i]!
      const ev = smallSignal.mosfets[i]!
      stampAdmittanceComplex(
        A,
        ckt.nodes,
        ev.effNd,
        ev.effNs,
        Complex.from(ev.gds, 0),
      )
      if (ev.gm !== 0) {
        stampTransconductanceComplex(
          A,
          ckt.nodes,
          ev.effNd,
          ev.effNs,
          m.ng,
          ev.effNs,
          Complex.from(ev.gm, 0),
        )
      }
    }

    for (let i = 0; i < ckt.Q.length; i++) {
      const q = ckt.Q[i]!
      const ev = smallSignal.bjts[i]!
      stampAdmittanceComplex(A, ckt.nodes, q.nb, q.ne, Complex.from(ev.gbe, 0))
      stampAdmittanceComplex(A, ckt.nodes, q.nb, q.nc, Complex.from(ev.gbc, 0))
      if (ev.gf !== 0) {
        stampTransconductanceComplex(
          A,
          ckt.nodes,
          q.nc,
          q.ne,
          q.nb,
          q.ne,
          Complex.from(ev.gf, 0),
        )
      }
      if (ev.gr !== 0) {
        stampTransconductanceComplex(
          A,
          ckt.nodes,
          q.nc,
          q.ne,
          q.nb,
          q.nc,
          Complex.from(-ev.gr, 0),
        )
      }
    }
  }

  return { A, b }
}

function simulateAC(ckt: ParsedCircuit) {
  if (!ckt.analyses.ac) return null

  const { mode, N, f1, f2 } = ckt.analyses.ac
  const nNodeVars = ckt.nodes.count() - 1
  const nVsrc = ckt.V.length
  const Nvar = nNodeVars + nVsrc

  const freqs = buildFrequencyArray({ mode, N, f1, f2 })

  const nodeVoltages: Record<string, Complex[]> = {}
  ckt.nodes.rev.forEach((name, id) => {
    if (id !== 0) nodeVoltages[name] = []
  })
  const elementCurrents: Record<string, Complex[]> = {}

  const twoPi = 2 * Math.PI
  const smallSignal =
    ckt.M.length > 0 || ckt.Q.length > 0
      ? solveDcOperatingPoint(ckt, Nvar)
      : null

  for (const f of freqs) {
    const { A, b } = buildLinearSystemForAC(ckt, f, Nvar, smallSignal)

    const x = solveComplex(A, b)

    for (let id = 1; id < ckt.nodes.count(); id++) {
      const idx = id - 1
      const nodeName = ckt.nodes.rev[id]
      if (!nodeName) continue
      const series = nodeVoltages[nodeName]
      if (!series) continue
      series.push(x[idx] ?? Complex.from(0, 0))
    }

    for (const r of ckt.R) {
      const v1 =
        r.n1 === 0 ? Complex.from(0, 0) : (x[r.n1 - 1] ?? Complex.from(0, 0))
      const v2 =
        r.n2 === 0 ? Complex.from(0, 0) : (x[r.n2 - 1] ?? Complex.from(0, 0))
      const Y = Complex.from(1 / r.R, 0)
      const i = Y.mul(v1.sub(v2))
      ;(elementCurrents[r.name] ||= []).push(i)
    }
    for (const c of ckt.C) {
      const v1 =
        c.n1 === 0 ? Complex.from(0, 0) : (x[c.n1 - 1] ?? Complex.from(0, 0))
      const v2 =
        c.n2 === 0 ? Complex.from(0, 0) : (x[c.n2 - 1] ?? Complex.from(0, 0))
      const Y = Complex.from(0, twoPi * f * c.C)
      const i = Y.mul(v1.sub(v2))
      ;(elementCurrents[c.name] ||= []).push(i)
    }
    for (const l of ckt.L) {
      const v1 =
        l.n1 === 0 ? Complex.from(0, 0) : (x[l.n1 - 1] ?? Complex.from(0, 0))
      const v2 =
        l.n2 === 0 ? Complex.from(0, 0) : (x[l.n2 - 1] ?? Complex.from(0, 0))
      const denom = Complex.from(0, twoPi * f * l.L)
      const Y =
        denom.abs() < EPS ? Complex.from(0, 0) : Complex.from(1, 0).div(denom)
      const i = Y.mul(v1.sub(v2))
      ;(elementCurrents[l.name] ||= []).push(i)
    }
    for (const vs of ckt.V) {
      const i = x[vs.index] ?? Complex.from(0, 0)
      ;(elementCurrents[vs.name] ||= []).push(i)
    }
  }

  return { freqs, nodeVoltages, elementCurrents }
}

export { simulateAC }
