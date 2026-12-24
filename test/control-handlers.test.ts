import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ControlOperation, controlHandlers, restControlHandlers, toolControlHandlers } from "../src/control-handlers.ts";
import type { CpeControlService } from "../src/cpe-controls.ts";

/**
 * The router's controls, once for REST and the agents' tools: each runs one call of the control
 * service, REST adds `ok: true`, a tool adds `ok: true` and its notice. A stub service answers every
 * call with the method's name, so nothing talks to a router; the PIN is a placeholder.
 */

interface Call {
  method: string;
  args: unknown[];
}

/** A control service whose every method records its call and answers `{ from: <method> }`. */
function stubControls(): { controls: CpeControlService; calls: Call[] } {
  const calls: Call[] = [];
  const controls = new Proxy(
    {},
    {
      get: (_target, method) => (...args: unknown[]) => {
        calls.push({ method: String(method), args });
        return Promise.resolve({ from: String(method) });
      },
    }
  ) as CpeControlService;
  return { controls, calls };
}

const INPUT = { sentinel: true };
const PIN = { action: "lock", pin: "1234" };

/** Each control: what it is given, the service call it makes and what it returns. */
const CASES: ReadonlyArray<{ op: ControlOperation; input: unknown; method: string; args: unknown[]; result: Record<string, unknown> }> = [
  { op: "bandLock", input: INPUT, method: "lockBands", args: [INPUT], result: { lockState: { from: "lockBands" } } },
  { op: "cellLock", input: INPUT, method: "lockCell", args: [INPUT], result: { lockState: { from: "lockCell" } } },
  { op: "unlock", input: undefined, method: "unlockAllLocks", args: [], result: { lockState: { from: "unlockAllLocks" } } },
  { op: "securitySwitches", input: INPUT, method: "setSecuritySwitches", args: [INPUT], result: { settings: { from: "setSecuritySwitches" } } },
  { op: "wifi7", input: INPUT, method: "setWifi7Settings", args: [INPUT], result: { wifi7: { from: "setWifi7Settings" } } },
  { op: "antenna", input: INPUT, method: "setAntennaMode", args: [INPUT], result: { antenna: { from: "setAntennaMode" } } },
  { op: "mobileData", input: INPUT, method: "setMobileData", args: [INPUT], result: { from: "setMobileData" } },
  { op: "reconnect", input: undefined, method: "reconnectCellular", args: [], result: { from: "reconnectCellular" } },
  { op: "routerCellScan", input: undefined, method: "scanNearbyCells", args: [{ confirm: true }], result: { from: "scanNearbyCells" } },
  { op: "reboot", input: undefined, method: "rebootRouter", args: [{ confirm: true }], result: { from: "rebootRouter" } },
  { op: "networkMode", input: { mode: "lte" }, method: "setNetworkMode", args: ["lte", { confirm: true }], result: { from: "setNetworkMode" } },
  { op: "operatorScan", input: undefined, method: "scanOperators", args: [{ confirm: true }], result: { operators: { from: "scanOperators" } } },
  { op: "operatorSelect", input: INPUT, method: "selectOperator", args: [INPUT, { confirm: true }], result: { from: "selectOperator" } },
  { op: "simSlot", input: INPUT, method: "setSimSlot", args: [INPUT, { confirm: true }], result: { from: "setSimSlot" } },
  { op: "simPin", input: PIN, method: "setSimPinLock", args: [true, "1234", { confirm: true }], result: { from: "setSimPinLock" } },
  { op: "airplaneSwitch", input: INPUT, method: "setAirplaneMode", args: [INPUT, { confirm: true }], result: { from: "setAirplaneMode" } },
  { op: "roaming", input: INPUT, method: "setRoaming", args: [INPUT, { confirm: true }], result: { from: "setRoaming" } },
  { op: "apn", input: INPUT, method: "setApn", args: [INPUT, { confirm: true }], result: { from: "setApn" } },
  { op: "dataLimit", input: INPUT, method: "setDataLimit", args: [INPUT, { confirm: true }], result: { from: "setDataLimit" } },
  { op: "trafficReset", input: undefined, method: "resetTraffic", args: [{ confirm: true }], result: { from: "resetTraffic" } },
  { op: "ussd", input: INPUT, method: "sendUssd", args: [INPUT, { confirm: true }], result: { ussd: { from: "sendUssd" } } },
];

type Run = (input: unknown, call: unknown) => Promise<Record<string, unknown>>;

describe("the router's controls, once for every entrance", () => {
  it("runs one call of the control service for each control and returns what it did", async () => {
    const { controls, calls } = stubControls();
    const handlers = controlHandlers(controls) as unknown as Record<ControlOperation, Run>;
    assert.deepEqual(Object.keys(handlers).sort(), CASES.map((c) => c.op).sort(), "every control has its case here");
    for (const { op, input, method, args, result } of CASES) {
      calls.length = 0;
      assert.deepEqual(await handlers[op](input, { confirm: true }), result, op);
      assert.deepEqual(calls, [{ method, args }], `${op} calls ${method} once`);
    }
  });

  it("enters a SIM PIN, or turns its lock off, by the action given", async () => {
    const { controls, calls } = stubControls();
    const { simPin } = controlHandlers(controls);
    await simPin({ action: "enter", pin: "1234" }, { confirm: true });
    await simPin({ action: "unlock", pin: "1234" }, { confirm: false });
    assert.deepEqual(calls, [
      { method: "enterSimPin", args: ["1234", { confirm: true }] },
      { method: "setSimPinLock", args: [false, "1234", { confirm: false }] },
    ]);
  });

  it("answers REST and an agent's tool with the same result and ok: true", async () => {
    const { controls } = stubControls();
    const rest = restControlHandlers(controls) as unknown as Record<ControlOperation, Run>;
    const ops = CASES.map((c) => c.op);
    const tools = toolControlHandlers(() => controls, ops) as unknown as Record<ControlOperation, Run>;
    for (const { op, input, result } of CASES) {
      assert.deepEqual(await rest[op](input, { confirm: true }), { ok: true, ...result }, `REST ${op}`);
      assert.deepEqual(await tools[op](input, { confirm: true }), { ok: true, ...result }, `tool ${op}`);
    }
  });

  it("puts a tool's notice in front of a result that holds someone else's words, and passes the confirm the call carried", async () => {
    const { controls, calls } = stubControls();
    const tools = toolControlHandlers(() => controls, ["ussd", "networkMode"], { ussd: "operator text" });
    assert.deepEqual(Object.keys(await tools.ussd(INPUT as never, { confirm: true })), ["ok", "untrustedDataNotice", "ussd"]);
    assert.deepEqual(await tools.networkMode({ mode: "auto", fiveGMode: "sa" }, {}), { ok: true, from: "setNetworkMode" });
    assert.deepEqual(calls.at(-1), { method: "setNetworkMode", args: ["auto", { confirm: false, fiveGMode: "sa" }] });
  });
});
