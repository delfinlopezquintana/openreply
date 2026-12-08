export interface FreeSlotsRequest {
  offerId: string;
  /** Placeholder of the offer's booking link (harness offers[].booking.linkPlaceholder). */
  linkPlaceholder: string;
  /** IANA zone the slots are rendered in (the person's, or the client's if unknown). */
  timeZone: string;
  max: number;
}

export interface CalendarPort {
  /** Human-readable free slots (already formatted in `timeZone`), soonest first. [] when none or no calendar. */
  freeSlots(req: FreeSlotsRequest): Promise<string[]>;
}
