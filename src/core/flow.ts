// How multi-step flows talk to the UI: progress text and yes/no questions.

export type Tone = "info" | "warn" | "danger";

export interface ConfirmSpec {
  title: string;
  lines: string[];
  tone?: Tone;
  yes?: string;
  /** null hides the No button (an OK-only message). */
  no?: string | null;
  /** Which button starts selected. Default: yes. */
  defaultYes?: boolean;
}

export interface FlowUi {
  progress(text: string): void;
  confirm(spec: ConfirmSpec): Promise<boolean>;
}

/** A problem with what the user entered or the order of steps: shown as a notice, not a crash. */
export class UserError extends Error {}
