// `==highlighted text==`. Not part of CommonMark or GFM, so Milkdown knows nothing
// about it: this adds the Markdown syntax (modelled on GFM strikethrough, with
// exactly two `=`), the `mark` schema, a command, a shortcut and the input rule.

import { markRule } from "@milkdown/kit/prose";
import { toggleMark } from "@milkdown/kit/prose/commands";
import { $command, $inputRule, $markSchema, $remark } from "@milkdown/kit/utils";
import { splice } from "micromark-util-chunked";
import { classifyCharacter } from "micromark-util-classify-character";
import { resolveAll } from "micromark-util-resolve-all";

/* eslint-disable @typescript-eslint/no-explicit-any */

const EQUALS = 61;
const SEQUENCE = "highlightSequenceTemporary";

const isAsciiAlnum = (code: number | null): boolean =>
  code !== null && /[A-Za-z0-9]/.test(String.fromCharCode(code));

// --- Markdown -> syntax tree --------------------------------------------------

function tokenize(this: any, effects: any, ok: any, nok: any) {
  const previous = this.previous;
  const events = this.events;
  let size = 0;

  const more = (code: number | null): any => {
    if (code === EQUALS) {
      if (size > 1) return nok(code);
      effects.consume(code);
      size++;
      return more;
    }
    if (size !== 2) return nok(code);
    const token = effects.exit(SEQUENCE);
    const before = classifyCharacter(previous);
    const after = classifyCharacter(code);
    // the comparison in `a==b` is not a delimiter
    const inWord = isAsciiAlnum(previous) && isAsciiAlnum(code);
    token._open = !inWord && (!after || (after === 2 && Boolean(before)));
    token._close = !inWord && (!before || (before === 2 && Boolean(after)));
    return ok(code);
  };

  return (code: number | null): any => {
    if (previous === EQUALS && events[events.length - 1][1].type !== "characterEscape") {
      return nok(code);
    }
    effects.enter(SEQUENCE);
    return more(code);
  };
}

/** Pair up the delimiter runs found by `tokenize`. */
function resolveHighlight(events: any[], context: any): any[] {
  let index = -1;
  while (++index < events.length) {
    if (events[index][0] !== "enter" || events[index][1].type !== SEQUENCE || !events[index][1]._close) {
      continue;
    }
    let open = index;
    while (open--) {
      if (events[open][0] !== "exit" || events[open][1].type !== SEQUENCE || !events[open][1]._open) {
        continue;
      }
      events[index][1].type = "highlightSequence";
      events[open][1].type = "highlightSequence";
      const highlight = {
        type: "highlight",
        start: { ...events[open][1].start },
        end: { ...events[index][1].end },
      };
      const text = {
        type: "highlightText",
        start: { ...events[open][1].end },
        end: { ...events[index][1].start },
      };
      const next: any[] = [
        ["enter", highlight, context],
        ["enter", events[open][1], context],
        ["exit", events[open][1], context],
        ["enter", text, context],
      ];
      const insideSpan = context.parser.constructs.insideSpan.null;
      if (insideSpan) {
        splice(next, next.length, 0, resolveAll(insideSpan, events.slice(open + 1, index), context));
      }
      splice(next, next.length, 0, [
        ["exit", text, context],
        ["enter", events[index][1], context],
        ["exit", events[index][1], context],
        ["exit", highlight, context],
      ]);
      splice(events, open - 1, index - open + 3, next);
      index = open + next.length - 2;
      break;
    }
  }
  for (const event of events) {
    if (event[1].type === SEQUENCE) event[1].type = "data";
  }
  return events;
}

const construct = { name: "highlight", tokenize, resolveAll: resolveHighlight };

const syntax = {
  text: { [EQUALS]: construct },
  insideSpan: { null: [construct] },
  attentionMarkers: { null: [EQUALS] },
};

const fromMarkdown = {
  canContainEols: ["highlight"],
  enter: {
    highlight(this: any, token: any) {
      this.enter({ type: "highlight", children: [] }, token);
    },
  },
  exit: {
    highlight(this: any, token: any) {
      this.exit(token);
    },
  },
};

// --- syntax tree -> Markdown --------------------------------------------------

function handleHighlight(node: any, _parent: any, state: any, info: any): string {
  const tracker = state.createTracker(info);
  const exit = state.enter("highlight");
  let value = tracker.move("==");
  value += state.containerPhrasing(node, { ...tracker.current(), before: value, after: "=" });
  value += tracker.move("==");
  exit();
  return value;
}
handleHighlight.peek = () => "=";

const toMarkdown = {
  // Escape only text that would be read back as a highlight, so that
  // `a == b` or `x==y` are saved exactly as written.
  unsafe: [
    {
      character: "=",
      before: "[^A-Za-z0-9=\\\\]",
      after: "=[^\\s=](?:[^\\n]*[^\\s=])?==(?![A-Za-z0-9=])",
      inConstruct: "phrasing",
      notInConstruct: ["autolink", "destinationLiteral", "destinationRaw", "reference", "titleQuote", "titleApostrophe"],
    },
  ],
  handlers: { highlight: handleHighlight },
};

/** An opening `==` inside a text: not part of a word, followed by something. */
const OPENER = /(?<![A-Za-z0-9=])==(?![\s=])/g;

/**
 * GFM reads the closing `==` of `==https://example.com==` as part of the bare
 * address, so the pair is never seen. Give the `==` back and build the highlight.
 */
export function repairBareAddresses(node: any): void {
  const children: any[] | undefined = node.children;
  if (!children) return;
  for (let i = 0; i < children.length; i++) {
    const link = children[i];
    const label = link.type === "link" && link.children?.length === 1 ? link.children[0] : null;
    if (label?.type !== "text" || !label.value.endsWith("==") || !link.url.endsWith("==")) {
      repairBareAddresses(link);
      continue;
    }
    for (let j = i - 1; j >= 0; j--) {
      if (children[j].type !== "text") continue;
      const text: string = children[j].value;
      // directly in front of the address the `==` ends its text node
      let at = j === i - 1 && /(?<![A-Za-z0-9=])==$/.test(text) ? text.length - 2 : -1;
      if (at < 0) at = [...text.matchAll(OPENER)].pop()?.index ?? -1;
      if (at < 0) continue;
      label.value = label.value.slice(0, -2);
      link.url = link.url.slice(0, -2);
      const inner = [{ type: "text", value: text.slice(at + 2) }, ...children.slice(j + 1, i + 1)];
      const parts = [
        { type: "text", value: text.slice(0, at) },
        { type: "highlight", children: inner.filter((n) => n.type !== "text" || n.value) },
      ].filter((n) => n.type !== "text" || n.value);
      children.splice(j, i - j + 1, ...parts);
      i = j + parts.length - 1;
      break;
    }
  }
}

const remarkHighlight = $remark("remarkHighlight", () => function (this: any) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(syntax);
  (data.fromMarkdownExtensions ??= []).push(fromMarkdown);
  (data.toMarkdownExtensions ??= []).push(toMarkdown);
  return repairBareAddresses;
} as any);

// --- editor -------------------------------------------------------------------

export const highlightSchema = $markSchema("highlight", () => ({
  parseDOM: [{ tag: "mark" }],
  toDOM: () => ["mark", 0],
  parseMarkdown: {
    match: (node) => node.type === "highlight",
    runner: (state, node, markType) => {
      state.openMark(markType);
      state.next(node.children);
      state.closeMark(markType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === "highlight",
    runner: (state, mark) => {
      state.withMark(mark, "highlight");
    },
  },
}));

export const toggleHighlightCommand = $command("ToggleHighlight", (ctx) => () =>
  toggleMark(highlightSchema.type(ctx)),
);

const highlightInputRule = $inputRule((ctx) =>
  // same capture layout as Milkdown's strikethrough rule: marker, then text
  markRule(/(?<![A-Za-z0-9=\\])(==)(?![\s=])(.*?[^\s=])\1$/, highlightSchema.type(ctx)),
);

export const highlightMark = [
  remarkHighlight, highlightSchema, toggleHighlightCommand, highlightInputRule,
].flat();
