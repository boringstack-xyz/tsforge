import { firstGrapheme } from "./segments";

export interface IKeyEvent {
  name: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  text: string;
}

const LEGACY_KEYS: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
};

const CODEPOINT_NAMES: Record<number, string> = {
  9: "tab",
  13: "return",
  27: "escape",
};

const ESC = "\x1b";
const CSI_U_PATTERN = /^(\d+)(?::\d+)*;(\d+)(?::\d+)*u/u;
const XTERM_PATTERN = /^27;(\d+);(\d+)~/u;
const LEGACY_PATTERN = /^([ABCDHF])/u;
const DELETE_SEQ = "\x1b[3~";
const ALT_CR = "\x1b\r";
const ALT_LF = "\x1b\n";
/** Shift+Tab — the standard "back-tab" CSI. Used to cycle session modes. */
const BACKTAB = "\x1b[Z";

interface IModifiers {
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
}

function decodeModifier(modBits: number): IModifiers {
  const bitValue = modBits - 1;

  return {
    shift: (bitValue & 1) !== 0,
    alt: (bitValue & 2) !== 0,
    ctrl: (bitValue & 4) !== 0,
  };
}

const DEFAULT_MODS: IModifiers = {
  shift: false,
  alt: false,
  ctrl: false,
};

function createKeyEvent(
  name: string,
  text = "",
  mods: IModifiers = DEFAULT_MODS
): IKeyEvent {
  return {
    name,
    text,
    shift: mods.shift,
    alt: mods.alt,
    ctrl: mods.ctrl,
  };
}

function tryParseCsiU(
  chunk: string,
  idx: number
): { event: IKeyEvent; len: number } | null {
  if (!chunk.startsWith(ESC + "[", idx)) {
    return null;
  }

  // Bounded slice: these sequences are short; slicing the whole remainder per
  // key made large pastes O(n²).
  const regexResult = CSI_U_PATTERN.exec(chunk.slice(idx + 2, idx + 34));

  if (!regexResult) {
    return null;
  }

  const cpStr = regexResult[1];
  const modStr = regexResult[2];

  if (cpStr === undefined || modStr === undefined) {
    return null;
  }

  const codepoint = Number.parseInt(cpStr, 10);
  const modBits = Number.parseInt(modStr, 10);
  const mods = decodeModifier(modBits);
  const name = CODEPOINT_NAMES[codepoint] ?? "char";
  const text = name === "char" ? String.fromCharCode(codepoint) : "";

  return {
    event: createKeyEvent(name, text, mods),
    len: 2 + regexResult[0].length,
  };
}

function tryParseXterm(
  chunk: string,
  idx: number
): { event: IKeyEvent; len: number } | null {
  if (!chunk.startsWith(ESC + "[", idx)) {
    return null;
  }

  const regexResult = XTERM_PATTERN.exec(chunk.slice(idx + 2, idx + 34));

  if (!regexResult) {
    return null;
  }

  const modStr = regexResult[1];
  const cpStr = regexResult[2];

  if (modStr === undefined || cpStr === undefined) {
    return null;
  }

  const modBits = Number.parseInt(modStr, 10);
  const codepoint = Number.parseInt(cpStr, 10);
  const mods = decodeModifier(modBits);
  const name = CODEPOINT_NAMES[codepoint] ?? "char";
  const text = name === "char" ? String.fromCharCode(codepoint) : "";

  return {
    event: createKeyEvent(name, text, mods),
    len: 2 + regexResult[0].length,
  };
}

function tryParseLegacy(
  chunk: string,
  idx: number
): { event: IKeyEvent; len: number } | null {
  if (!chunk.startsWith(ESC + "[", idx)) {
    return null;
  }

  const regexResult = LEGACY_PATTERN.exec(chunk.slice(idx + 2, idx + 4));

  if (!regexResult) {
    return null;
  }

  const key = regexResult[1];

  if (key === undefined) {
    return null;
  }

  const keyName = LEGACY_KEYS[key] ?? "unknown";

  return { event: createKeyEvent(keyName), len: 2 + regexResult[0].length };
}

function tryParsePrintable(
  chunk: string,
  idx: number
): { event: IKeyEvent; len: number } | null {
  // codePointAt (not charCodeAt) so an emoji / non-BMP char reads as one code
  // point instead of a lone surrogate. Reject only true control ranges: C0
  // controls, DEL, and C1 controls — everything else (accented Latin, CJK,
  // emoji, …) is printable text the editor must accept.
  const cp = chunk.codePointAt(idx);

  if (
    cp === undefined ||
    cp < 0x20 ||
    cp === 0x7f ||
    (cp >= 0x80 && cp <= 0x9f)
  ) {
    return null;
  }

  // Bounded first-cluster peel: segmenting the whole remainder per character
  // made a large paste O(n²).
  const grapheme = firstGrapheme(chunk.slice(idx, idx + 32));

  if (grapheme === undefined) {
    return null;
  }

  return {
    event: createKeyEvent("char", grapheme, DEFAULT_MODS),
    len: grapheme.length,
  };
}

interface IParseResult {
  event: IKeyEvent;
  len: number;
}

function parseOneKey(chunk: string, idx: number): IParseResult | null {
  const ch = chunk.charCodeAt(idx);

  // Kitty CSI-u
  const csiU = tryParseCsiU(chunk, idx);

  if (csiU !== null) {
    return csiU;
  }

  // xterm modifyOtherKeys
  const xterm = tryParseXterm(chunk, idx);

  if (xterm !== null) {
    return xterm;
  }

  // Legacy arrow/home/end/delete
  const legacy = tryParseLegacy(chunk, idx);

  if (legacy !== null) {
    return legacy;
  }

  if (chunk.startsWith(BACKTAB, idx)) {
    const shiftMods: IModifiers = { shift: true, alt: false, ctrl: false };

    return {
      event: createKeyEvent("backtab", "", shiftMods),
      len: BACKTAB.length,
    };
  }

  if (chunk.startsWith(DELETE_SEQ, idx)) {
    return { event: createKeyEvent("delete"), len: 4 };
  }

  // Alt+Return
  const altMods: IModifiers = { shift: false, alt: true, ctrl: false };

  if (chunk.startsWith(ALT_CR, idx)) {
    return { event: createKeyEvent("return", "", altMods), len: 2 };
  }

  if (chunk.startsWith(ALT_LF, idx)) {
    return { event: createKeyEvent("return", "", altMods), len: 2 };
  }

  // Plain return
  if (ch === 0x0d || ch === 0x0a) {
    return { event: createKeyEvent("return"), len: 1 };
  }

  // Backspace
  if (ch === 0x7f || ch === 0x08) {
    return { event: createKeyEvent("backspace"), len: 1 };
  }

  // Tab (raw 0x09 === Ctrl+I). Special-cased BEFORE the control-byte branch, the
  // same way return (0x0d) and backspace (0x08) are — otherwise 0x09 falls into
  // the generic ctrl+letter path and decodes as {char:"i", ctrl}, which has no
  // binding and gets inserted as a literal "i" on any non-Kitty terminal.
  if (ch === 0x09) {
    return { event: createKeyEvent("tab"), len: 1 };
  }

  // Control bytes
  if (ch >= 0x01 && ch <= 0x1a) {
    const text = String.fromCharCode(ch + 96);
    const ctrlMods: IModifiers = { shift: false, alt: false, ctrl: true };

    return { event: createKeyEvent("char", text, ctrlMods), len: 1 };
  }

  // Alt+printable
  const altCharMods: IModifiers = { shift: false, alt: true, ctrl: false };

  if (ch === 0x1b && idx + 1 < chunk.length) {
    const nextCh = chunk.charCodeAt(idx + 1);

    if (nextCh >= 0x20 && nextCh < 0x7f) {
      const text = chunk[idx + 1];

      return { event: createKeyEvent("char", text, altCharMods), len: 2 };
    }
  }

  // A bare ESC (recognized sequences were tried above) — the user pressed Escape.
  if (ch === 0x1b) {
    return { event: createKeyEvent("escape"), len: 1 };
  }

  // Printable
  return tryParsePrintable(chunk, idx);
}

const CSI_PARAM_MIN = 0x30;
const CSI_PARAM_MAX = 0x3f;
const CSI_INTERMEDIATE_MIN = 0x20;
const CSI_INTERMEDIATE_MAX = 0x2f;
const FINAL_MIN = 0x40;
const FINAL_MAX = 0x7e;

function isFinalByte(code: number): boolean {
  return code >= FINAL_MIN && code <= FINAL_MAX;
}

/** Length of a complete CSI (`ESC [ params intermediates final`) or SS3
 *  (`ESC O key`) sequence at `idx`, or 0 when there is none — including when
 *  it is cut short, which leaves a lone `ESC [` to mean Alt+[. */
function sequenceLength(chunk: string, idx: number): number {
  if (chunk.charCodeAt(idx) !== 0x1b) {
    return 0;
  }

  const kind = chunk[idx + 1];

  if (kind === "O") {
    return isFinalByte(chunk.charCodeAt(idx + 2)) ? 3 : 0;
  }

  if (kind !== "[") {
    return 0;
  }

  let i = idx + 2;

  while (
    chunk.charCodeAt(i) >= CSI_PARAM_MIN &&
    chunk.charCodeAt(i) <= CSI_PARAM_MAX
  ) {
    i += 1;
  }

  while (
    chunk.charCodeAt(i) >= CSI_INTERMEDIATE_MIN &&
    chunk.charCodeAt(i) <= CSI_INTERMEDIATE_MAX
  ) {
    i += 1;
  }

  return isFinalByte(chunk.charCodeAt(i)) ? i + 1 - idx : 0;
}

/**
 * Length of a well-formed escape sequence at `idx` that no binding recognises
 * (an unmapped function key, a focus report, a modified key this editor has no
 * use for), or 0. Such a sequence used to fall through to the Alt+key rule and
 * be typed: F5 put `15~` in the prompt. A key nobody handles does nothing.
 */
function unknownSequenceLength(chunk: string, idx: number): number {
  const length = sequenceLength(chunk, idx);

  if (length === 0) {
    return 0;
  }

  const parsed = parseOneKey(chunk, idx);

  // Recognised keys consume the whole sequence. The Alt+key fallback consumes
  // two bytes (`ESC [`) and leaves the rest to be typed — that is the tell.
  return parsed !== null && parsed.len >= length ? 0 : length;
}

export function decodeKeys(chunk: string): IKeyEvent[] {
  const events: IKeyEvent[] = [];
  let idx = 0;

  while (idx < chunk.length) {
    const unknown = unknownSequenceLength(chunk, idx);

    if (unknown > 0) {
      idx += unknown;
      continue;
    }

    const result = parseOneKey(chunk, idx);

    if (result !== null) {
      events.push(result.event);
      idx += result.len;
    } else {
      idx += 1;
    }
  }

  return events;
}
