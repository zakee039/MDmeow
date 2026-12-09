import { history, historyKeymap, defaultKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  LanguageDescription,
  type LanguageSupport,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type ViewUpdate,
} from "@codemirror/view";

import { mikuCreamCodeMirrorTheme } from "./miku-cream";
import type { FindStatus } from "./find-bar";
import { plainParagraphTransaction } from "./plain-paragraph-source";
import { bestCursorOffset, type CursorAnchor } from "./cursor-position";
import { isMarkdownPath } from "./file-types";

const setAlternateRows = StateEffect.define<boolean>();

const alternateRowsEnabled = StateField.define<boolean>({
  create: () => true,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setAlternateRows)) return effect.value;
    }
    return value;
  },
});

function alternateLineDecorations(view: EditorView): DecorationSet {
  if (!view.state.field(alternateRowsEnabled)) return Decoration.none;
  const ranges = [];
  for (const { from, to } of view.visibleRanges) {
    let line = view.state.doc.lineAt(from);
    while (line.from <= to) {
      if (line.number % 2 === 0) {
        ranges.push(Decoration.line({ class: "mdmeow-code-line-alt" }).range(line.from));
      }
      if (line.to >= view.state.doc.length) break;
      line = view.state.doc.line(line.number + 1);
    }
  }
  return Decoration.set(ranges, true);
}

const alternateRowsPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = alternateLineDecorations(view);
    }

    update(update: ViewUpdate): void {
      const toggled =
        update.startState.field(alternateRowsEnabled) !==
        update.state.field(alternateRowsEnabled);
      if (update.docChanged || update.viewportChanged || toggled) {
        this.decorations = alternateLineDecorations(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

const codeDocumentTheme = EditorView.theme({
  "&": {
    height: "100%",
    minHeight: "0",
    backgroundColor: "var(--bg)",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily:
      'var(--source-font, Consolas, "Courier New", Courier, monospace)',
    fontSize: "var(--source-font-size, 15px)",
    lineHeight: "1.6",
  },
  ".cm-content": {
    minWidth: "max-content",
    padding: "10px 0 48px",
    caretColor: "#147a74",
  },
  ".cm-content.cm-lineWrapping": {
    // Soft wrapping must use the viewport width, not the longest source line.
    minWidth: "0",
  },
  ".cm-line": {
    minHeight: "1.6em",
    padding: "0 28px",
    backgroundColor: "var(--bg)",
  },
  ".cm-line.mdmeow-code-line-alt": {
    backgroundColor: "var(--code-alt-row-color, #faffff)",
  },
  ".cm-gutters": {
    backgroundColor: "#f1f4f3",
    color: "#98a19e",
    borderRight: "1px solid #dce4e2",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "54px",
    padding: "0 12px 0 8px",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "#cfede9",
    color: "#5f7773",
    fontWeight: "600",
  },
  ".cm-line.cm-activeLine": {
    backgroundColor: "var(--bg)",
  },
  ".cm-line.cm-activeLine.mdmeow-code-line-alt": {
    backgroundColor: "var(--code-alt-row-color, #faffff)",
  },
  "&.cm-focused": {
    outline: "none",
  },
});

export class CodeEditor {
  readonly host: HTMLElement;
  onChange: () => void = () => {};
  onSelectionChange: () => void = () => {};

  #view: EditorView | null = null;
  #language = new Compartment();
  #lineWrap = new Compartment();
  #languageLoadToken = 0;
  #alternateRows = true;
  #lineWrapEnabled = true;
  #suppressChange = false;
  #markdownDocument = true;

  #query = "";
  #caseSensitive = false;
  #matches: number[] = [];
  #activeMatch = 0;

  constructor(host: HTMLElement) {
    this.host = host;
  }

  init(text = ""): void {
    if (this.#view) return;
    this.#view = new EditorView({
      state: this.#createState(text),
      parent: this.host,
    });
  }

  destroy(): void {
    this.#view?.destroy();
    this.#view = null;
  }

  #createState(text: string): EditorState {
    const extensions: Extension[] = [
      lineNumbers(),
      highlightActiveLineGutter(),
      history(),
      // The application owns the configurable Markdown action, including when it is disabled.
      Prec.highest(keymap.of([{ key: "Mod-Enter", run: () => this.#markdownDocument }])),
      keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
      bracketMatching(),
      highlightActiveLine(),
      // Preserve original line endings without collapsing mixed-EOL documents.
      // A lone CRLF (e.g. at EOF) must not cause hundreds of LF-only lines
      // to be displayed as a single giant CodeMirror line. When mixed with LF,
      // use LF as the structural separator: retained CR characters are kept
      // verbatim in the source and survive a save/reopen round-trip.
      EditorState.lineSeparator.of(
        /(^|[^\r])\n/.test(text) ? "\n" :
        /\r(?!\n)/.test(text) ? "\r" :
        text.includes("\r\n") ? "\r\n" : "\n",
      ),
      EditorState.tabSize.of(2),
      EditorView.contentAttributes.of({ spellcheck: "false", autocapitalize: "off" }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !this.#suppressChange) this.onChange();
        if (update.selectionSet) this.onSelectionChange();
      }),
      alternateRowsEnabled.init(() => this.#alternateRows),
      alternateRowsPlugin,
      ...mikuCreamCodeMirrorTheme,
      codeDocumentTheme,
      this.#lineWrap.of(this.#lineWrapEnabled ? EditorView.lineWrapping : []),
      this.#language.of([]),
    ];
    return EditorState.create({ doc: text, extensions });
  }

  async setDocument(
    text: string,
    path: string | null,
    scrollTop = 0,
  ): Promise<void> {
    if (!this.#view) this.init();
    if (!this.#view) return;
    this.#markdownDocument = isMarkdownPath(path);
    this.#clearFindState();
    this.#suppressChange = true;
    this.#view.setState(this.#createState(text));
    this.#suppressChange = false;
    await this.setLanguageForPath(path);
    requestAnimationFrame(() => {
      if (this.#view) this.#view.scrollDOM.scrollTop = scrollTop;
    });
  }

  getText(): string {
    const state = this.#view?.state;
    return state ? state.sliceDoc(0, state.doc.length) : "";
  }

  setText(text: string): void {
    if (!this.#view) return;
    const current = this.getText();
    if (current === text) return;
    this.#suppressChange = true;
    this.#view.dispatch({
      changes: { from: 0, to: this.#view.state.doc.length, insert: text },
      selection: EditorSelection.cursor(0),
    });
    this.#suppressChange = false;
    this.#clearFindState();
  }

  async setLanguageForPath(path: string | null): Promise<void> {
    this.#markdownDocument = isMarkdownPath(path);
    const view = this.#view;
    if (!view) return;
    const token = ++this.#languageLoadToken;
    const filename = path?.replace(/\\/g, "/").split("/").pop() ?? "untitled.md";
    const description = LanguageDescription.matchFilename(languages, filename);
    let support: LanguageSupport | null = null;
    try {
      support = description ? await description.load() : null;
    } catch {
      support = null;
    }
    if (!this.#view || token !== this.#languageLoadToken) return;
    this.#view.dispatch({
      effects: this.#language.reconfigure(support ? [support] : []),
    });
    this.host.dataset.language = description?.name ?? "Plain Text";
  }

  setAlternateRows(enabled: boolean): void {
    this.#alternateRows = enabled;
    this.#view?.dispatch({ effects: setAlternateRows.of(enabled) });
  }

  setLineWrap(enabled: boolean): void {
    if (this.#lineWrapEnabled === enabled) return;
    this.#lineWrapEnabled = enabled;
    this.#view?.dispatch({
      effects: this.#lineWrap.reconfigure(enabled ? EditorView.lineWrapping : []),
    });
  }

  focus(): void {
    this.#view?.focus();
  }

  get scrollTop(): number {
    return this.#view?.scrollDOM.scrollTop ?? 0;
  }

  set scrollTop(value: number) {
    if (this.#view) this.#view.scrollDOM.scrollTop = value;
  }

  get scrollHeight(): number {
    return this.#view?.scrollDOM.scrollHeight ?? 0;
  }

  get clientHeight(): number {
    return this.#view?.scrollDOM.clientHeight ?? 0;
  }

  /** Caret context in this editor's *visible* source line. If the caret is
   * outside the viewport, let the main window preserve its scroll position. */
  cursorAnchor(): CursorAnchor | null {
    const view = this.#view;
    if (!view) return null;
    const pos = view.state.selection.main.head;
    const coords = view.coordsAtPos(pos);
    const rect = view.scrollDOM.getBoundingClientRect();
    if (!coords || rect.height < 1 ||
        coords.top < rect.top || coords.top > rect.bottom) return null;
    const line = view.state.doc.lineAt(pos);
    const prefix = line.text.match(/^\s*(?:#{1,6}\s+|>\s*|[-+*]\s+|\d+[.)]\s+)/)?.[0].length ?? 0;
    const column = Math.max(0, pos - line.from - prefix);
    const text = line.text.slice(prefix);
    // Formatting delimiters are not visible as characters in WYSIWYG.
    const before = text.slice(Math.max(0, column - 32), column).replace(/[*_`~]/g, "").slice(-28);
    const after = text.slice(column, column + 32).replace(/[*_`~]/g, "").slice(0, 28);
    if (!before && !after) return null;
    return {
      before, after,
      fraction: pos / Math.max(1, view.state.doc.length),
      viewportY: Math.min(0.95, Math.max(0.05, (coords.top - rect.top) / rect.height)),
    };
  }

  restoreCursor(anchor: CursorAnchor): boolean {
    const view = this.#view;
    if (!view) return false;
    const pos = bestCursorOffset(this.getText(), anchor);
    if (pos === null || pos > view.state.doc.length) return false;
    view.dispatch({
      selection: EditorSelection.cursor(pos),
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    view.focus();
    requestAnimationFrame(() => {
      const coords = view.coordsAtPos(pos);
      if (!coords) return;
      const rect = view.scrollDOM.getBoundingClientRect();
      view.scrollDOM.scrollTop += coords.top - rect.top - rect.height * anchor.viewportY;
    });
    return true;
  }

  selectionText(): string {
    const view = this.#view;
    if (!view) return "";
    const range = view.state.selection.main;
    return view.state.sliceDoc(range.from, range.to);
  }

  insertText(text: string): void {
    const view = this.#view;
    if (!view) return;
    const range = view.state.selection.main;
    view.dispatch({
      changes: { from: range.from, to: range.to, insert: text },
      selection: EditorSelection.cursor(range.from + text.length),
    });
    view.focus();
  }

  toggleHighlight(): void {
    const view = this.#view;
    if (!view || view.state.readOnly) return;
    const { from, to } = view.state.selection.main;
    const selected = view.state.doc.sliceString(from, to);
    if (selected.includes("\n")) return;
    const wrapped = selected.startsWith("==") && selected.endsWith("==") && selected.length >= 4;
    const outside = !wrapped && from >= 2 && view.state.doc.sliceString(from - 2, from) === "==" &&
      view.state.doc.sliceString(to, to + 2) === "==";
    const start = outside ? from - 2 : from;
    const end = outside ? to + 2 : to;
    const insert = outside ? selected : wrapped ? selected.slice(2, -2) : "==" + selected + "==";
    const anchor = start + (outside || wrapped ? 0 : 2);
    const head = anchor + (wrapped ? insert.length : selected.length);
    view.dispatch({ changes: { from: start, to: end, insert }, selection: { anchor, head } });
    view.focus();
  }

  insertPlainParagraph(): boolean {
    const view = this.#view;
    if (!view || view.state.readOnly) return false;
    view.dispatch(plainParagraphTransaction(view.state));
    view.focus();
    return true;
  }

  #replaceRange(text: string, from: number, to: number): void {
    const view = this.#view;
    if (!view) return;
    view.dispatch({
      changes: { from, to, insert: text },
      selection: EditorSelection.cursor(from + text.length),
    });
  }

  #recomputeMatches(): void {
    this.#matches = [];
    if (!this.#query) return;
    // Search offsets must use CodeMirror's logical document coordinates;
    // getText() may use CRLF, which has different string offsets.
    const text = this.#view?.state.doc.toString() ?? "";
    const haystack = this.#caseSensitive ? text : text.toLowerCase();
    const needle = this.#caseSensitive ? this.#query : this.#query.toLowerCase();
    const stride = Math.max(1, needle.length);
    let index = haystack.indexOf(needle);
    while (index !== -1) {
      this.#matches.push(index);
      index = haystack.indexOf(needle, index + stride);
    }
    if (this.#activeMatch >= this.#matches.length) this.#activeMatch = 0;
  }

  #selectActiveMatch(): void {
    const view = this.#view;
    if (!view || !this.#matches.length) return;
    if (this.#activeMatch >= this.#matches.length) this.#activeMatch = 0;
    const from = this.#matches[this.#activeMatch];
    const to = from + this.#query.length;
    // Keep the find / replace field focused while typing a search query.
    // Dispatching the source selection already scrolls to the active match.
    view.dispatch({
      selection: { anchor: from, head: to },
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
  }

  #findStatus(): FindStatus {
    return {
      count: this.#matches.length,
      index: this.#matches.length ? this.#activeMatch + 1 : 0,
    };
  }

  findSet(query: string, caseSensitive: boolean): FindStatus {
    this.#query = query;
    this.#caseSensitive = caseSensitive;
    this.#activeMatch = 0;
    this.#recomputeMatches();
    this.#selectActiveMatch();
    return this.#findStatus();
  }

  findStep(dir: 1 | -1): FindStatus {
    if (!this.#matches.length) return this.#findStatus();
    this.#activeMatch =
      (this.#activeMatch + dir + this.#matches.length) % this.#matches.length;
    this.#selectActiveMatch();
    return this.#findStatus();
  }

  findReplace(replacement: string): FindStatus {
    if (!this.#matches.length || !this.#query) return this.#findStatus();
    const from = this.#matches[this.#activeMatch] ?? this.#matches[0];
    const current = this.#view?.state.doc.toString().slice(from, from + this.#query.length) ?? "";
    const hit = this.#caseSensitive
      ? current === this.#query
      : current.toLowerCase() === this.#query.toLowerCase();
    if (hit) this.#replaceRange(replacement, from, from + this.#query.length);
    this.#recomputeMatches();
    this.#selectActiveMatch();
    return this.#findStatus();
  }

  findReplaceAll(replacement: string): FindStatus {
    if (!this.#query) return this.#findStatus();
    const escaped = this.#query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(escaped, this.#caseSensitive ? "g" : "gi");
    const current = this.#view?.state.doc.toString() ?? "";
    const next = current.replace(re, () => replacement);
    if (next !== current) this.#replaceRange(next, 0, this.#view?.state.doc.length ?? 0);
    this.#activeMatch = 0;
    this.#recomputeMatches();
    return this.#findStatus();
  }

  findClear(): void {
    this.#clearFindState();
  }

  #clearFindState(): void {
    this.#query = "";
    this.#matches = [];
    this.#activeMatch = 0;
  }
}

