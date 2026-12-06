import { VT_300K } from "../constants/physics"
import type {
  CircuitNodeIndex,
  ParsedBjt,
  ParsedMosfet,
} from "../parsing/parseNetlist"
import { stampAdmittanceReal } from "./stampAdmittanceReal"
import { stampCurrentReal } from "./stampCurrentReal"
import { stampTransconductanceReal } from "./stampTransconductanceReal"

const GMIN = 1e-12

export interface MosfetEvalResult {
  effNd: number
  effNs: number
  s: number
  id: number
  gm: number
  gds: number
  ieq: number
  drainCurrent: number
}

export interface BjtEvalResult {
  s: number
  vbe: number
  vbc: number
  ic: number
  ib: number
  gbe: number
  gbc: number
  gf: number
  gr: number
  ieqBe: number
  ieqBc: number
  ieqT: number
}

/**
 * SPICE3-style pn-junction voltage limiting to keep exponential updates
 * bounded and convergent during Newton-Raphson iterations.
 */
function limitPnJunction(
  vNew: number,
  vOld: number,
  vt: number,
  is: number,
): number {
  const safeIs = Math.max(is, 1e-30)
  const vCrit = vt * Math.log(vt / (Math.SQRT2 * safeIs))
  if (vNew > vCrit && Math.abs(vNew - vOld) > 2 * vt) {
    if (vOld > 0) {
      const arg = 1 + (vNew - vOld) / vt
      if (arg > 0) {
        return vOld + vt * Math.log(arg)
      }
      return vCrit
    }
    return vt * Math.log(vNew / vt)
  }
  return Math.max(-5, Math.min(vNew, 1.2))
}

/**
 * Evaluate Level-1 Shichman-Hodges MOSFET model (NMOS/PMOS, forward & reverse).
 */
export function evaluateMosfet(
  m: ParsedMosfet,
  vd: number,
  vg: number,
  vs: number,
): MosfetEvalResult {
  const model = m.model
  if (!model) {
    return {
      effNd: m.nd,
      effNs: m.ns,
      s: 1,
      id: 0,
      gm: 0,
      gds: GMIN,
      ieq: 0,
      drainCurrent: 0,
    }
  }

  const s = model.type === "nmos" ? 1 : -1
  const vto = s * model.Vto
  const beta = model.Kp * (m.W / m.L)
  const lambda = model.Lambda

  const rawVds = s * (vd - vs)
  const reverse = rawVds < 0
  const effNd = reverse ? m.ns : m.nd
  const effNs = reverse ? m.nd : m.ns
  const vEffD = reverse ? vs : vd
  const vEffS = reverse ? vd : vs

  const vgs = s * (vg - vEffS)
  const vds = s * (vEffD - vEffS)
  const vov = vgs - vto

  let id = 0
  let gm = 0
  let gds = GMIN

  if (vov > 0) {
    if (vds < vov) {
      // Linear / triode region
      const core = vov * vds - 0.5 * vds * vds
      const mod = 1 + lambda * vds
      id = beta * core * mod
      gm = beta * vds * mod
      gds = beta * (vov - vds) * mod + beta * core * lambda + GMIN
    } else {
      // Saturation region
      const halfVovSq = 0.5 * vov * vov
      const mod = 1 + lambda * vds
      id = beta * halfVovSq * mod
      gm = beta * vov * mod
      gds = beta * halfVovSq * lambda + GMIN
    }
  }

  const ieq = s * (id - gm * vgs - gds * vds)
  const drainCurrent = reverse ? -s * id : s * id

  return { effNd, effNs, s, id, gm, gds, ieq, drainCurrent }
}

export function stampMosfetReal(
  A: number[][],
  b: number[],
  nodes: CircuitNodeIndex,
  m: ParsedMosfet,
  vd: number,
  vg: number,
  vs: number,
): MosfetEvalResult {
  const ev = evaluateMosfet(m, vd, vg, vs)
  stampAdmittanceReal(A, nodes, ev.effNd, ev.effNs, ev.gds)
  if (ev.gm !== 0) {
    stampTransconductanceReal(
      A,
      nodes,
      ev.effNd,
      ev.effNs,
      m.ng,
      ev.effNs,
      ev.gm,
    )
  }
  if (ev.ieq !== 0) {
    stampCurrentReal(b, nodes, ev.effNd, ev.effNs, ev.ieq)
  }
  return ev
}

/**
 * Evaluate Ebers-Moll BJT model (NPN/PNP) with junction limiting.
 */
export function evaluateBjt(
  q: ParsedBjt,
  vc: number,
  vb: number,
  ve: number,
  vbeOld: number,
  vbcOld: number,
  applyLimit: boolean,
): BjtEvalResult {
  const model = q.model
  if (!model) {
    return {
      s: 1,
      vbe: 0,
      vbc: 0,
      ic: 0,
      ib: 0,
      gbe: GMIN,
      gbc: GMIN,
      gf: 0,
      gr: 0,
      ieqBe: 0,
      ieqBc: 0,
      ieqT: 0,
    }
  }

  const s = model.type === "npn" ? 1 : -1
  const vtf = model.Nf * VT_300K
  const vtr = model.Nr * VT_300K

  const rawVbe = s * (vb - ve)
  const rawVbc = s * (vb - vc)

  const vbe = applyLimit
    ? limitPnJunction(rawVbe, vbeOld, vtf, model.Is)
    : Math.max(-5, Math.min(rawVbe, 1.2))
  const vbc = applyLimit
    ? limitPnJunction(rawVbc, vbcOld, vtr, model.Is)
    : Math.max(-5, Math.min(rawVbc, 1.2))

  const expF = Math.exp(Math.min(vbe / vtf, 40))
  const expR = Math.exp(Math.min(vbc / vtr, 40))

  const iF = model.Is * (expF - 1)
  const iR = model.Is * (expR - 1)
  const gf = (model.Is / vtf) * expF
  const gr = (model.Is / vtr) * expR

  const iBe = iF / model.Bf
  const iBc = iR / model.Br
  const gbe = gf / model.Bf + GMIN
  const gbc = gr / model.Br + GMIN

  const iT = iF - iR
  const ic = s * (iT - iBc)
  const ib = s * (iBe + iBc)

  const ieqBe = s * (iBe - gbe * vbe)
  const ieqBc = s * (iBc - gbc * vbc)
  const ieqT = s * (iT - gf * vbe + gr * vbc)

  return { s, vbe, vbc, ic, ib, gbe, gbc, gf, gr, ieqBe, ieqBc, ieqT }
}

export function stampBjtReal(
  A: number[][],
  b: number[],
  nodes: CircuitNodeIndex,
  q: ParsedBjt,
  vc: number,
  vb: number,
  ve: number,
  vbeOld: number,
  vbcOld: number,
  applyLimit: boolean,
): BjtEvalResult {
  const ev = evaluateBjt(q, vc, vb, ve, vbeOld, vbcOld, applyLimit)
  stampAdmittanceReal(A, nodes, q.nb, q.ne, ev.gbe)
  stampCurrentReal(b, nodes, q.nb, q.ne, ev.ieqBe)
  stampAdmittanceReal(A, nodes, q.nb, q.nc, ev.gbc)
  stampCurrentReal(b, nodes, q.nb, q.nc, ev.ieqBc)
  if (ev.gf !== 0) {
    stampTransconductanceReal(A, nodes, q.nc, q.ne, q.nb, q.ne, ev.gf)
  }
  if (ev.gr !== 0) {
    stampTransconductanceReal(A, nodes, q.nc, q.ne, q.nb, q.nc, -ev.gr)
  }
  if (ev.ieqT !== 0) {
    stampCurrentReal(b, nodes, q.nc, q.ne, ev.ieqT)
  }
  return ev
}
