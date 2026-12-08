/** Setter v2 — fake CalendarPort: fixed slots (or an error) and a record of the requests. */

import type { CalendarPort, FreeSlotsRequest } from "../../ports/calendar";

export interface FakeCalendar extends CalendarPort {
  requests: FreeSlotsRequest[];
  /** Replace the answer; pass an Error to make the next calls fail. */
  respond(result: string[] | Error): void;
}

export function createFakeCalendar(initial: string[] | Error = []): FakeCalendar {
  let result = initial;
  const requests: FreeSlotsRequest[] = [];
  return {
    requests,
    respond(next) {
      result = next;
    },
    async freeSlots(req) {
      requests.push(req);
      if (result instanceof Error) throw result;
      return result.slice(0, req.max);
    },
  };
}
