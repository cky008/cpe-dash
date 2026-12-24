import type { ControlAction, WriteFeature } from "./features.ts";

/**
 * The states the write gate (`device-access.ts`) and the device report (`device-profile.ts`) share:
 * what a write feature or a read section is on this router, and what a generic write's read-back
 * showed. Types only, so the report never imports the gate (`test/import-cycles.test.ts`);
 * `device-access.ts` exports them as well.
 */

/**
 * What a write feature is on the router the gate goes by:
 * - `verified`: a write the verification of this model covers, or one verified on it (`VERIFIED_FEATURES`): open;
 * - `enabled`: a write FengSui implements for this router, which nobody verified on a real one: open
 *   by default, sent as an experimental write;
 * - `disabled`: such a write (or one users verified on this model) its owner turned off: refused;
 * - `unsupported`: FengSui implements it for the family, but the probe did not find what it needs: refused;
 * - `not_implemented`: FengSui has no implementation of it for this router: refused;
 * - `unknown`: not identified yet: no model (a write reads it in its own session first), or an identification
 *   stored before an upgrade that never asked for what this write needs.
 */
export type WriteFeatureState = "verified" | "enabled" | "disabled" | "unsupported" | "not_implemented" | "unknown";

/**
 * Why a write is in its state (`DeviceAccess.writeReason`). An explanation only: the gate goes by
 * `WriteFeatureState`, whose values stay as they are.
 * - `open`: FengSui may write it to the router (`verified` or `enabled`);
 * - `not_implemented`: FengSui has no implementation of it for this router (`not_implemented`);
 * - `unsupported`: the router said it has no such interface or keeps it off, or a report on record says so;
 * - `insufficient`: the identification did not read enough to tell (`unsupported` to the gate as well);
 * - `disabled`: its owner turned it off;
 * - `unknown`: not identified yet.
 */
export type WriteReason = "open" | "not_implemented" | "unsupported" | "insufficient" | "disabled" | "unknown";

/**
 * What reading a write back showed (multi-model phase 3): `match`, `mismatch`, `unknown`
 * (the read-back could not tell), `pending` (a redial or reboot, checked by the next polls),
 * `accepted` (the router took a write that leaves nothing to read back: a search for networks, a USSD
 * code the operator answered) or `none` (nothing was written to check).
 */
export type ReadbackOutcome = "match" | "mismatch" | "unknown" | "pending" | "accepted" | "none";

/**
 * Why a read-back is not a match, from a fixed set so a result never carries a value: `differs` (the
 * router reports another value than written), `unreadable` (the read-back failed or named nothing),
 * `send_failed` / `send_unconfirmed` (send-status lists the recipient as failed / never settled),
 * `no_change` / `unclear_change` (the SMS counts did not move / moved by another amount), `no_restart`
 * (a redial or reboot the polls show did not happen), `no_evidence` (no poll could tell in time).
 */
export type ReadbackReason = "differs" | "unreadable" | "send_failed" | "send_unconfirmed" | "no_change" | "unclear_change" | "no_restart" | "no_evidence";

/**
 * What reading a setting back showed after one written form of a write went out (a write with several
 * forms on record tries them in turn): `applied` (it reads as written: the form this router takes),
 * `refused` (the router answered an error code and the setting reads as before), `no_effect` (the
 * router answered OK, or nothing, and the setting reads as before), `differs` (the setting reads as
 * neither) or `unknown` (the read-back failed, so no other form was sent).
 */
export type WriteFormResult = "applied" | "refused" | "no_effect" | "differs" | "unknown";

/**
 * One written form a write tried, in the order sent: the endpoint, the form's name (the driver's own,
 * such as `decimal` or `mask`; `restore` is the earlier setting written back after no form took), what
 * the read-back showed and the router's error code (`null`: it gave none). Never a value.
 */
export interface WriteFormAttempt {
  endpoint: string;
  form: string;
  result: WriteFormResult;
  code: string | null;
}

/**
 * One write that reads itself back (every experimental write, and the verified ones that do), as FengSui keeps it for the device report (the last
 * 20, `state.json`): the endpoints, the router's code and the read-back, never a value it wrote.
 */
export interface WriteResultRecord {
  id: string;
  atIso: string;
  action: ControlAction;
  feature: WriteFeature;
  /** The router's model as it may be shown (`?` when it is not plain text). */
  model: string;
  endpoints: string[];
  /** `applied`: the router took the write; `failed`: it refused it (`code`) or the session broke. */
  outcome: "applied" | "failed";
  code: string | null;
  readback: ReadbackOutcome;
  reason: ReadbackReason | null;
  /** The written forms it tried, in order, where the write has more than one on record (left out otherwise). */
  forms?: WriteFormAttempt[];
}

/**
 * The model as a whole. `allowed`: a verified model; `experimental`: every other model; `unknown`: no
 * model identified yet. Whether one write is verified, experimental or closed is in `features`, on
 * every model: a verified model has experimental writes too.
 */
export type WriteAccess = "allowed" | "experimental" | "unknown";

/**
 * `verified`: a verified model, read the verified way; `available`: this model answered it;
 * `unavailable`: it answered without it (`100002` / `100003`, or an answer FengSui cannot read), so it
 * is not on this model; `unknown`: not read yet.
 */
export type ReadState = "verified" | "available" | "unavailable" | "unknown";

export interface ReadCapability {
  state: ReadState;
  /** The router's error code when `unavailable` (`null`: an answer FengSui could not read). */
  code: string | null;
}
