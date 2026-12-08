/** Setter v2 — fake ClockPort: time only moves when the test says so (sleep advances it and is recorded). */

import type { ClockPort } from "../../ports/clock";

export interface FakeClock extends ClockPort {
  /** Every sleep requested, in order. */
  sleeps: number[];
  advance(ms: number): void;
  set(date: Date): void;
}

export function createFakeClock(start: Date = new Date("2026-12-09T10:00:00Z")): FakeClock {
  let current = start.getTime();
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => new Date(current),
    async sleep(ms) {
      sleeps.push(ms);
      current += ms;
    },
    advance(ms) {
      current += ms;
    },
    set(date) {
      current = date.getTime();
    },
  };
}
