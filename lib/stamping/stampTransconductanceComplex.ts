import { Complex } from "../math/Complex"
import type { CircuitNodeIndex } from "../parsing/parseNetlist"

function stampTransconductanceComplex(
  A: Complex[][],
  nidx: CircuitNodeIndex,
  nOutPlus: number,
  nOutMinus: number,
  nCtrlPlus: number,
  nCtrlMinus: number,
  gm: Complex,
) {
  const iOutP = nidx.matrixIndexOfNode(nOutPlus)
  const iOutM = nidx.matrixIndexOfNode(nOutMinus)
  const iCtrlP = nidx.matrixIndexOfNode(nCtrlPlus)
  const iCtrlM = nidx.matrixIndexOfNode(nCtrlMinus)

  if (iOutP >= 0) {
    const row = A[iOutP]
    if (!row) throw new Error("Matrix row missing while stamping")
    if (iCtrlP >= 0) row[iCtrlP] = row[iCtrlP]?.add(gm) ?? gm
    if (iCtrlM >= 0)
      row[iCtrlM] = row[iCtrlM]?.sub(gm) ?? Complex.from(0, 0).sub(gm)
  }
  if (iOutM >= 0) {
    const row = A[iOutM]
    if (!row) throw new Error("Matrix row missing while stamping")
    if (iCtrlP >= 0)
      row[iCtrlP] = row[iCtrlP]?.sub(gm) ?? Complex.from(0, 0).sub(gm)
    if (iCtrlM >= 0) row[iCtrlM] = row[iCtrlM]?.add(gm) ?? gm
  }
}

export { stampTransconductanceComplex }
