import type {
  AirplaneModeControlResponse,
  AntennaControlResponse,
  ApnControlResponse,
  DataLimitControlResponse,
  LockStateResponse,
  MobileDataControlResponse,
  NeighborScanResponse,
  NetworkModeControlResponse,
  OperatorControlResponse,
  OperatorScanResponse,
  RebootResponse,
  ReconnectResponse,
  RoamingControlResponse,
  SecurityControlResponse,
  SimPinControlResponse,
  SimSlotControlResponse,
  TrafficResetResponse,
  UssdResponse,
  Wifi7ControlResponse,
} from "./api-contract.ts";
import type { CpeControlService } from "./cpe-controls.ts";
import type { InputOf, OperationName } from "./operations/registry.ts";

/**
 * The router's controls, once for every entrance: each handler is one call of the control service
 * and returns what the call did, with nothing of the entrance in it. REST adds `ok: true`
 * (`restControlHandlers`); an MCP tool adds `ok: true` and, where the result holds an operator's
 * words, its notice; Telegram calls the control service itself. The checks before a call (`confirm`,
 * the first input check, an agent's observed-cell check) are the entrances' own. A PIN and a USSD
 * code pass through here and are kept nowhere.
 */

/** What a control's response holds besides `ok`. */
type ResultOf<Response> = Omit<Response, "ok">;

/** What one call of a control carries beyond its input: the `confirm` it was sent with. */
export interface ControlCall {
  readonly confirm: boolean;
}

/** What each control returns, as the REST contract (`api-contract.ts`) has it without `ok`. */
export interface ControlResults {
  readonly bandLock: ResultOf<LockStateResponse>;
  readonly cellLock: ResultOf<LockStateResponse>;
  readonly unlock: ResultOf<LockStateResponse>;
  readonly securitySwitches: ResultOf<SecurityControlResponse>;
  readonly wifi7: ResultOf<Wifi7ControlResponse>;
  readonly antenna: ResultOf<AntennaControlResponse>;
  readonly mobileData: ResultOf<MobileDataControlResponse>;
  readonly routerCellScan: ResultOf<NeighborScanResponse>;
  readonly reconnect: ResultOf<ReconnectResponse>;
  readonly reboot: ResultOf<RebootResponse>;
  readonly networkMode: ResultOf<NetworkModeControlResponse>;
  readonly operatorScan: ResultOf<OperatorScanResponse>;
  readonly operatorSelect: ResultOf<OperatorControlResponse>;
  readonly simSlot: ResultOf<SimSlotControlResponse>;
  readonly simPin: ResultOf<SimPinControlResponse>;
  readonly airplaneSwitch: ResultOf<AirplaneModeControlResponse>;
  readonly roaming: ResultOf<RoamingControlResponse>;
  readonly apn: ResultOf<ApnControlResponse>;
  readonly dataLimit: ResultOf<DataLimitControlResponse>;
  readonly trafficReset: ResultOf<TrafficResetResponse>;
  readonly ussd: ResultOf<UssdResponse>;
}

export type ControlOperation = keyof ControlResults & OperationName;

export type ControlHandlers = { readonly [O in ControlOperation]: (input: InputOf<O>, call: ControlCall) => Promise<ControlResults[O]> };

export function controlHandlers(controls: CpeControlService): ControlHandlers {
  return {
    bandLock: async (bands) => ({ lockState: await controls.lockBands(bands) }),
    cellLock: async (command) => ({ lockState: await controls.lockCell(command) }),
    unlock: async () => ({ lockState: await controls.unlockAllLocks() }),
    securitySwitches: async (change) => ({ settings: await controls.setSecuritySwitches(change) }),
    wifi7: async (switches) => ({ wifi7: await controls.setWifi7Settings(switches) }),
    antenna: async (mode) => ({ antenna: await controls.setAntennaMode(mode) }),
    mobileData: async (enabled) => await controls.setMobileData(enabled),
    routerCellScan: async (_input, { confirm }) => await controls.scanNearbyCells({ confirm }),
    reconnect: async () => await controls.reconnectCellular(),
    reboot: async (_input, { confirm }) => await controls.rebootRouter({ confirm }),
    networkMode: async ({ mode, fiveGMode }, { confirm }) => await controls.setNetworkMode(mode, { confirm, ...(fiveGMode ? { fiveGMode } : {}) }),
    operatorScan: async (_input, { confirm }) => ({ operators: await controls.scanOperators({ confirm }) }),
    operatorSelect: async (choice, { confirm }) => await controls.selectOperator(choice, { confirm }),
    simSlot: async (slot, { confirm }) => await controls.setSimSlot(slot, { confirm }),
    simPin: async ({ action, pin }, { confirm }) => (action === "enter" ? await controls.enterSimPin(pin, { confirm }) : await controls.setSimPinLock(action === "lock", pin, { confirm })),
    airplaneSwitch: async (enabled, { confirm }) => await controls.setAirplaneMode(enabled, { confirm }),
    roaming: async (enabled, { confirm }) => await controls.setRoaming(enabled, { confirm }),
    apn: async (choice, { confirm }) => await controls.setApn(choice, { confirm }),
    dataLimit: async (limit, { confirm }) => await controls.setDataLimit(limit, { confirm }),
    trafficReset: async (_input, { confirm }) => await controls.resetTraffic({ confirm }),
    ussd: async (request, { confirm }) => ({ ussd: await controls.sendUssd(request, { confirm }) }),
  };
}

/** The REST form of every control: its result with `ok: true` in front. */
export type RestControlHandlers = { readonly [O in ControlOperation]: (input: InputOf<O>, call: ControlCall) => Promise<{ ok: true } & ControlResults[O]> };

export function restControlHandlers(controls: CpeControlService): RestControlHandlers {
  const handlers = controlHandlers(controls) as Readonly<Record<ControlOperation, (input: unknown, call: ControlCall) => Promise<object>>>;
  return Object.fromEntries(
    Object.entries(handlers).map(([op, handler]) => [op, async (input: unknown, call: ControlCall) => ({ ok: true as const, ...(await handler(input, call)) })])
  ) as unknown as RestControlHandlers;
}

/** An agent's tool form of some controls: the REST result, with a notice in front where the result holds someone else's words. */
export type ToolControlHandlers<Ops extends ControlOperation> = {
  readonly [O in Ops]: (input: InputOf<O>, args: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>;
};

export function toolControlHandlers<Ops extends ControlOperation>(
  controls: () => CpeControlService,
  ops: ReadonlyArray<Ops>,
  notices: Partial<Readonly<Record<Ops, string>>> = {}
): ToolControlHandlers<Ops> {
  const handler = (op: Ops) => async (input: unknown, args: Readonly<Record<string, unknown>>) => {
    const run = controlHandlers(controls())[op] as (input: unknown, call: ControlCall) => Promise<object>;
    const notice = notices[op];
    // The server has refused a write without `confirm: true` already
    return { ok: true, ...(notice === undefined ? {} : { untrustedDataNotice: notice }), ...(await run(input, { confirm: args["confirm"] === true })) };
  };
  return Object.fromEntries(ops.map((op) => [op, handler(op)])) as unknown as ToolControlHandlers<Ops>;
}
