import { test, expect } from "bun:test"
import {
  simulate,
  spiceyTranToVGraphs,
  eecEngineTranToVGraphs,
} from "lib/index"
import { runNgspiceTransient } from "../fixtures/ngspice-transient"
import { compareVoltageLevels } from "../fixtures/compare-voltage-levels"

const boostConverterNetlist = `
* Circuit JSON to SPICE Netlist
.MODEL D D
.MODEL SWMOD SW
LL1 N1 N2 1
DD1 N2 N3 D
CC1 N3 0 10U
RR1 N3 0 1K
SM1 N2 0 N4 0 SWMOD
Vsimulation_voltage_source_0 N1 0 DC 5
Vsimulation_voltage_source_1 N4 0 PULSE(0 10 0 1n 1n 0.00068 0.001)
.PRINT TRAN V(n1) V(n3)
.tran 0.001 0.1 uic
.END
`

test("transient: boost converter output voltage matches ngspice", async () => {
  const spiceyResult = simulate(boostConverterNetlist)
  expect(spiceyResult.tran).not.toBeNull()
  if (!spiceyResult.tran) return

  const ngspiceResult = await runNgspiceTransient(boostConverterNetlist, {
    probes: spiceyResult.circuit.probes.tran,
  })

  const vGraphsSpicey = spiceyTranToVGraphs(
    spiceyResult.tran,
    spiceyResult.circuit,
    "boost_accuracy_check",
  )
  const vGraphsNgspice = eecEngineTranToVGraphs(
    ngspiceResult,
    spiceyResult.circuit,
    "boost_accuracy_check",
  )

  const comparison = compareVoltageLevels(vGraphsSpicey, vGraphsNgspice)
  const n3 = comparison.nodes.N3
  expect(n3).toBeDefined()
  expect(n3!.percentage_difference).toBeLessThan(3)

  // Steady-state output voltage at t = 100ms must be boosted (~15V), not ~4.3V
  const finalN3 = spiceyResult.tran.nodeVoltages.N3?.at(-1) ?? 0
  expect(finalN3).toBeGreaterThan(14)
  expect(finalN3).toBeLessThan(16.5)
})
