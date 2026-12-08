import type { WebExtensionApi } from "@codexhost/shared-contracts";
import {
  activateWebGroups,
  createGroupHandoffBridge,
  createThreadClaims,
} from "./group-web.js";
import { activateWebHandoffs } from "./handoff-web.js";
import { activateWebPath } from "./path-web.js";
import { activateWebRoleRows } from "./role-web.js";

/** codexhost Web loads this module and calls `activate` once per activation. */
export function activate(api: WebExtensionApi): () => void {
  // A Thread a handoff group holds stays with its handoff; group chats fold their other members.
  // When a handoff chain's newest Thread is a group member identified by room id, the chain follows
  // it into the group instead.
  const claims = createThreadClaims();
  const groupHandoffs = createGroupHandoffBridge();
  const stops = [
    activateWebHandoffs(api, { onClaims: claims.publish, groupHandoffs }),
    activateWebGroups(api, { claims, groupHandoffs }),
    activateWebPath(api),
    activateWebRoleRows(api),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
