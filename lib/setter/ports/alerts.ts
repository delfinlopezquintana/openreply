/** A button in the email; a plain line with the address elsewhere. Same shape as alert.ts. */
export interface AlertLink {
  label: string;
  url: string;
}

export interface AlertMessage {
  text: string;
  /** Email subject; defaults to the start of the text. */
  subject?: string;
  /** Extra lines the caller chose to include. By default nothing the person wrote travels. */
  details?: string[];
  links?: AlertLink[];
  urgent?: boolean;
}

/** Same outcomes as sendAlert in alert.ts. */
export type AlertResult = "sent" | "logged" | "failed";

export interface AlertsPort {
  /** To the account owner (the reviewer in dry run is the adapter's business). */
  notifyOwner(accountId: string, message: AlertMessage): Promise<AlertResult>;
  /** To the reviewer who approves drafts. */
  notifyReviewer(accountId: string, message: AlertMessage): Promise<AlertResult>;
}
