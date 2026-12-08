import type { AlertsPort } from "./alerts";
import type { CalendarPort } from "./calendar";
import type { ChannelPort } from "./channel";
import type { ClockPort } from "./clock";
import type { CrmPort } from "./crm";
import type { LlmPort } from "./llm";
import type { LockPort } from "./lock";
import type { StorePort } from "./store";

export * from "./alerts";
export * from "./calendar";
export * from "./channel";
export * from "./clock";
export * from "./crm";
export * from "./llm";
export * from "./lock";
export * from "./store";

/** Everything the v2 engine touches outside itself. Adapters are built in one place; tests pass fakes. */
export interface Ports {
  llm: LlmPort;
  channel: ChannelPort;
  calendar: CalendarPort;
  alerts: AlertsPort;
  crm: CrmPort;
  store: StorePort;
  lock: LockPort;
  clock: ClockPort;
}
