import {
  blockChatMath,
  chatMathBlockInterrupts,
  chatMathBlockStart,
  chatMathStart,
  inlineChatMath,
} from "@openbot/contracts/chat-math";
import { chatTagReferenceAt } from "@openbot/contracts/chat-tag-references";
import { replyTables } from "@openbot/contracts/markdown-tables";
import { replaceEqualDeep } from "@tanstack/react-query";
import { Marked, type MarkedExtension, type Token, type Tokens, type TokensList } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import { nextPhoneNumberIndex, phoneNumberAtStart } from "./chat-phone-number";

const options: MarkedExtension = {
  gfm: true,
  breaks: true,
  tokenizer: {
    lheading(source) {
      const heading = this.rules.block.lheading.exec(source);
      return heading && chatMathBlockInterrupts(source, heading[0].length) ? undefined : false;
    },
  },
  extensions: [
    {
      name: "blockMath",
      level: "block",
      start: chatMathBlockStart,
      tokenizer(source) {
        const math = blockChatMath(source);
        if (math) return { type: "blockMath", raw: math.raw, text: math.tex, display: true };
      },
    },
    {
      name: "inlineMath",
      level: "inline",
      start: chatMathStart,
      tokenizer(source) {
        const math = inlineChatMath(source);
        if (math) return { type: "inlineMath", raw: math.raw, text: math.tex, display: math.display };
      },
    },
    {
      name: "chatTag",
      level: "inline",
      start: (source) => source.indexOf("@["),
      tokenizer(source) {
        const reference = chatTagReferenceAt(source);
        if (!reference) return;
        const raw = source.slice(0, reference.end);
        switch (reference.kind) {
          case "agent":
            return { type: "agentMention", raw };
          case "skill":
          case "mcp":
            return { type: "skillMention", raw };
          case "tab":
            return { type: "tabMention", raw };
          case "quote":
            return { type: "text", raw, text: `“${reference.name}”` };
          case "thread":
            return { type: "text", raw, text: reference.name };
        }
      },
    },
    {
      name: "phoneNumber",
      level: "inline",
      start: nextPhoneNumberIndex,
      tokenizer(source, tokens) {
        if (this.lexer.state.inLink) return;
        const phone = phoneNumberAtStart(source, tokens.at(-1)?.raw.at(-1) ?? "");
        if (!phone) return;
        return {
          type: "link",
          raw: phone.text,
          href: phone.href,
          title: null,
          text: phone.text,
          tokens: [{ type: "text", raw: phone.text, text: phone.text, escaped: false }],
        };
      },
    },
  ],
};
const markdown = new Marked(options, markedCjkFriendly());
const replyMarkdown = new Marked(options, markedCjkFriendly(), replyTables);

export function parseChatMarkdownDocument(body: string): TokensList {
  return markdown.lexer(body);
}

const MAX_STREAMING_BODIES = 8;
const REPARSED_BLOCKS = 2;
const REPARSED_LIST_ITEMS = 2;
const ENDED_BY_BLANK_LINE = new Set(["paragraph", "heading", "hr", "table", "blockquote", "html", "code", "blockMath"]);
const INLINE_STATE_TAG = /<\/?(?:a|pre|code|kbd|script)[\s>]/i;
interface StreamingBody {
  body: string;
  tokens: TokensList;
  parser: Marked;
  dependsOnWholeBody: boolean;
  settledLength: number;
}
interface SettledPrefix {
  blocks: number;
  blocksLength: number;
  listItems: number;
  length: number;
}
const streamingBodies: StreamingBody[] = [];

function isList(token: Token | undefined): token is Tokens.List {
  return token?.type === "list";
}

function hasLinks(tokens: TokensList): boolean {
  return Object.keys(tokens.links).length > 0;
}

function rawLength(tokens: readonly Token[]): number {
  return tokens.reduce((length, token) => length + token.raw.length, 0);
}

function settledBlocks(tokens: readonly Token[]): number {
  let blocks = 0;
  for (let index = tokens.length - 1; index > 0; index -= 1) {
    if (tokens[index]?.type !== "space") {
      blocks += 1;
      continue;
    }
    const before = tokens[index - 1];
    if (
      blocks >= REPARSED_BLOCKS &&
      before &&
      ENDED_BY_BLANK_LINE.has(before.type) &&
      !(before.type === "code" && before.codeBlockStyle === "indented")
    )
      return index + 1;
  }
  return 0;
}

function settledPrefix(tokens: readonly Token[]): SettledPrefix {
  const settled = settledBlocks(tokens);
  const listIndex = tokens.findLastIndex((token) => isList(token) && token.items.length > REPARSED_LIST_ITEMS);
  const list = listIndex >= settled ? tokens[listIndex] : undefined;
  const items = isList(list) ? list.items.slice(0, -REPARSED_LIST_ITEMS) : [];
  const blocks = items.length ? listIndex : settled;
  const blocksLength = rawLength(tokens.slice(0, blocks));
  return { blocks, blocksLength, listItems: items.length, length: blocksLength + rawLength(items) };
}

function dependsOnWholeBody(text: string): boolean {
  return text.includes("\r") || chatMathBlockStart(text) !== undefined;
}

export function parseStreamingChatMarkdown(body: string, looseTables = false): TokensList {
  const parser = looseTables ? replyMarkdown : markdown;
  let index = -1;
  for (const [candidate, entry] of streamingBodies.entries()) {
    if (
      entry.parser === parser &&
      body.startsWith(entry.body) &&
      (index < 0 || entry.body.length > (streamingBodies[index]?.body.length ?? 0))
    )
      index = candidate;
  }
  const previous = index >= 0 ? streamingBodies.splice(index, 1)[0] : undefined;
  const next = previous
    ? continueParse(body, previous)
    : { body, tokens: parser.lexer(body), parser, dependsOnWholeBody: dependsOnWholeBody(body), settledLength: 0 };
  if (streamingBodies.length >= MAX_STREAMING_BODIES) streamingBodies.shift();
  streamingBodies.push(next);
  return next.tokens;
}

function shareUnchanged(previous: TokensList, tokens: Token[], links: TokensList["links"]): TokensList {
  return Object.assign(
    tokens.map((token, index) => replaceEqualDeep(previous[index], token)),
    { links },
  );
}

function continueParse(body: string, previous: StreamingBody): StreamingBody {
  if (body === previous.body) return previous;
  const { parser, tokens } = previous;
  const settled = settledPrefix(tokens);
  const lineStart = previous.body.lastIndexOf("\n") + 1;
  const wholeBody =
    previous.dependsOnWholeBody ||
    dependsOnWholeBody(body.slice(lineStart)) ||
    INLINE_STATE_TAG.test(body.slice(previous.settledLength, settled.length));
  const parsed =
    wholeBody || !settled.length || hasLinks(tokens) || rawLength(tokens) !== previous.body.length
      ? undefined
      : parseRest(body, previous, settled);
  const next = parsed ?? parser.lexer(body);
  return {
    body,
    tokens: shareUnchanged(tokens, next, next.links),
    parser,
    dependsOnWholeBody: wholeBody,
    settledLength: Math.max(previous.settledLength, settled.length),
  };
}

function parseRest(body: string, { tokens, parser }: StreamingBody, settled: SettledPrefix): TokensList | undefined {
  const rest = parser.lexer(body.slice(settled.length));
  if (hasLinks(rest)) return;
  const blocks = tokens.slice(0, settled.blocks);
  if (!settled.listItems) return Object.assign([...blocks, ...rest], { links: rest.links });
  const list = tokens[settled.blocks];
  const continued = rest[0];
  if (!isList(list) || !isList(continued)) return;
  if (continued.ordered !== list.ordered || continued.loose !== list.loose) return;
  const joined: Tokens.List = {
    ...continued,
    raw: body.slice(settled.blocksLength, settled.length) + continued.raw,
    start: list.start,
    items: [...list.items.slice(0, settled.listItems), ...continued.items],
  };
  return Object.assign([...blocks, joined, ...rest.slice(1)], { links: rest.links });
}

const MAX_CACHED_BODIES = 600;
const parsedBodies = new Map<string, TokensList>();

function cacheKey(body: string, looseTables: boolean) {
  return (looseTables ? "reply:" : "text:") + body;
}

export function preloadChatMarkdown(body: string): boolean {
  if (parsedBodies.has(cacheKey(body, true))) return false;
  parseFinishedChatMarkdown(body, true);
  return true;
}

export function parseFinishedChatMarkdown(body: string, looseTables = false) {
  const key = cacheKey(body, looseTables);
  const cached = parsedBodies.get(key);
  if (cached) {
    parsedBodies.delete(key);
    parsedBodies.set(key, cached);
    return cached;
  }
  const tokens = (looseTables ? replyMarkdown : markdown).lexer(body);
  const oldest = parsedBodies.keys().next().value;
  if (parsedBodies.size >= MAX_CACHED_BODIES && oldest !== undefined) parsedBodies.delete(oldest);
  parsedBodies.set(key, tokens);
  return tokens;
}

export function parseInlineChatMarkdown(body: string): Token[] {
  const tokens = new markdown.Lexer(markdown.defaults).inlineTokens(body);
  return [{ type: "paragraph", raw: body, text: body, tokens }];
}

export function walkChatMarkdown(tokens: Token[], visit: (token: Token) => void): void {
  void markdown.walkTokens(tokens, visit);
}
