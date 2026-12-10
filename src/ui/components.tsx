// Shared pieces: header, footer, status badge, text field row, dialog.
import type { ReactNode } from "react";
import type { DisplayPhase } from "../core/client";
import type { ConfirmSpec } from "../core/flow";
import { phaseLabel, phaseTone } from "../core/format";
import { SCREENS, type PromptSpec, type ScreenId } from "./context";
import { viewport, type EditState } from "./textedit";
import { LOGO_ART, LOGO_COLOR } from "./logo-art";
import { phaseColor, theme, toneColor } from "./theme";

/** Cuts a string to `width` characters, ending with … when cut. */
export function fit(s: string, width: number): string {
  const c = Array.from(s);
  if (width <= 0) return "";
  if (c.length <= width) return s;
  return width === 1 ? "…" : c.slice(0, width - 1).join("") + "…";
}

export function textWidth(s: string): number {
  return Array.from(s).length;
}

export function StatusBadge({ phase }: { phase: DisplayPhase }) {
  return <span fg={phaseColor(phaseTone(phase))}>{`● ${phaseLabel(phase)}`}</span>;
}

export function Header({ screen, phase, width }: { screen: ScreenId; phase: DisplayPhase | null; width: number }) {
  const tabs = SCREENS.map((s) => ({ ...s, label: ` ${s.id} ${s.name} ` }));
  const badge = phase ? `● ${phaseLabel(phase)}` : "…";
  const used = tabs.reduce((n, t) => n + textWidth(t.label) + 1, 0);
  const gap = Math.max(1, width - used - textWidth(badge));
  return (
    <box height={1} flexDirection="row">
      <text wrapMode="none">
        {tabs.map((t) => [
          t.id === screen ? (
            <span key={`t${t.id}`} fg={theme.tabActiveFg} bg={theme.tabActiveBg}>
              {t.label}
            </span>
          ) : (
            <span key={`t${t.id}`} fg={theme.dim}>
              {t.label}
            </span>
          ),
          <span key={`s${t.id}`}> </span>,
        ])}
        <span>{" ".repeat(gap)}</span>
        {phase ? <StatusBadge phase={phase} /> : <span fg={theme.dim}>{badge}</span>}
      </text>
    </box>
  );
}

export type FooterRight = { kind: "busy"; text: string; frame: string } | { kind: "notice"; text: string; color: string } | null;

export function Footer({ hints, right, width }: { hints: string; right: FooterRight; width: number }) {
  const rightText = right ? (right.kind === "busy" ? `${right.frame} ${right.text}` : right.text) : "";
  const maxRight = Math.max(0, Math.floor(width * 0.6));
  const r = fit(rightText, maxRight);
  const leftWidth = Math.max(0, width - textWidth(r) - (r ? 2 : 0));
  const l = fit(hints, leftWidth);
  const pad = Math.max(0, width - textWidth(l) - textWidth(r));
  const rightColor = right ? (right.kind === "busy" ? theme.busy : right.color) : theme.dim;
  return (
    <box height={1} flexDirection="row">
      <text wrapMode="none">
        <span fg={theme.dim}>{l}</span>
        <span>{" ".repeat(pad)}</span>
        <span fg={rightColor}>{r}</span>
      </text>
    </box>
  );
}

/** One "label  value" line in a card. */
export function InfoRow({ label, children, width = 16 }: { label: string; children: ReactNode; width?: number }) {
  return (
    <text wrapMode="none">
      <span fg={theme.dim}>{label.padEnd(width)}</span>
      {children}
    </text>
  );
}

/** A settings row: selection marker, label, and the field (with a cursor while editing). */
export function FieldRow(props: {
  label: string;
  state: EditState;
  selected: boolean;
  editing: boolean;
  mask?: string;
  placeholder?: string;
  width: number;
}) {
  const { label, state, selected, editing, mask, placeholder, width } = props;
  const labelW = 12;
  const fieldW = Math.max(8, width - labelW - 2);
  const marker = selected ? "› " : "  ";
  if (!editing) {
    const shown = viewport({ value: state.value, cursor: 0 }, fieldW, mask).text;
    return (
      <text wrapMode="none">
        <span fg={selected ? theme.accent : theme.dim}>{marker}</span>
        <span fg={selected ? theme.text : theme.dim}>{label.padEnd(labelW)}</span>
        {shown ? <span fg={theme.text}>{shown}</span> : <span fg={theme.faint}>{fit(placeholder ?? "", fieldW)}</span>}
      </text>
    );
  }
  const vp = viewport(state, fieldW, mask);
  const c = Array.from(vp.text);
  const before = c.slice(0, vp.cursor).join("");
  const at = c[vp.cursor] ?? " ";
  const after = c.slice(vp.cursor + 1).join("");
  return (
    <text wrapMode="none">
      <span fg={theme.accent}>{marker}</span>
      <span fg={theme.accent}>{label.padEnd(labelW)}</span>
      <span fg={theme.text} bg={theme.selectBg}>
        {before}
      </span>
      <span fg={theme.cursorFg} bg={theme.cursorBg}>
        {at}
      </span>
      <span fg={theme.text} bg={theme.selectBg}>
        {after}
      </span>
    </text>
  );
}

/** A [ button ] on the Settings screen. */
export function ButtonRow({ label, selected }: { label: string; selected: boolean }) {
  return (
    <text wrapMode="none">
      <span fg={selected ? theme.accent : theme.dim}>{selected ? "› " : "  "}</span>
      {selected ? (
        <span fg={theme.tabActiveFg} bg={theme.accent}>{`[ ${label} ]`}</span>
      ) : (
        <span fg={theme.text}>{`[ ${label} ]`}</span>
      )}
    </text>
  );
}

export type DialogState =
  | { kind: "confirm"; spec: ConfirmSpec; selected: 0 | 1; resolve: (v: boolean) => void }
  | { kind: "prompt"; spec: PromptSpec; field: EditState; resolve: (v: string | null) => void };

export function Dialog({ dialog, width }: { dialog: DialogState; width: number }) {
  const tone = dialog.kind === "confirm" ? (dialog.spec.tone ?? "info") : "info";
  const color = toneColor(tone);
  const boxWidth = Math.max(30, Math.min(width, 100));
  const inner = boxWidth - 4;
  const lines = dialog.spec.lines;
  let buttons: ReactNode;
  let help: string;
  if (dialog.kind === "confirm") {
    const yes = dialog.spec.yes ?? "Yes";
    const no = dialog.spec.no === undefined ? "No" : dialog.spec.no;
    const btn = (label: string, on: boolean, key: string) =>
      on ? (
        <span key={key} fg={theme.tabActiveFg} bg={color}>{`[ ${label} ]`}</span>
      ) : (
        <span key={key} fg={theme.text}>{`[ ${label} ]`}</span>
      );
    buttons =
      no === null ? (
        <text wrapMode="none">{btn(yes, true, "y")}</text>
      ) : (
        <text wrapMode="none">
          {btn(yes, dialog.selected === 0, "y")}
          <span>{"   "}</span>
          {btn(no, dialog.selected === 1, "n")}
        </text>
      );
    help = no === null ? "Enter or Esc to close" : "y / n · ← → choose · Enter confirm · Esc cancel";
  } else {
    buttons = (
      <FieldRow label={dialog.spec.label} state={dialog.field} selected editing width={inner} />
    );
    help = "Enter OK · Esc cancel · Ctrl+V paste · Ctrl+U clear";
  }
  return (
    <box flexDirection="column" alignItems="center" width={width}>
      <box
        border
        borderStyle="rounded"
        borderColor={color}
        title={` ${dialog.spec.title} `}
        titleAlignment="left"
        flexDirection="column"
        paddingX={1}
        width={boxWidth}
      >
        {lines.map((l, i) => (
          <text key={i} fg={theme.text} wrapMode="word">
            {l === "" ? " " : l}
          </text>
        ))}
        <text> </text>
        {buttons}
        <text fg={theme.dim} wrapMode="none">
          {fit(help, inner)}
        </text>
      </box>
    </box>
  );
}

/** The largest logo art that fits in `maxRows` × `maxCols`, or null if none does. */
export function pickLogo(maxRows: number, maxCols: number): string[] | null {
  const sizes = Object.keys(LOGO_ART)
    .map(Number)
    .sort((a, b) => b - a);
  for (const rows of sizes) {
    const art = LOGO_ART[rows]!;
    if (rows <= maxRows && textWidth(art[0] ?? "") <= maxCols) return art;
  }
  return null;
}

/** The logo, drawn with block characters in its own blue. */
export function Logo({ art }: { art: string[] }) {
  return (
    <box flexDirection="column">
      {art.map((line, i) => (
        <text key={i} fg={LOGO_COLOR} wrapMode="none">
          {line}
        </text>
      ))}
    </box>
  );
}
