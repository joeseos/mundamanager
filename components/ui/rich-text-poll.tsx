'use client';

import { Node, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { HiX } from 'react-icons/hi';
import { LuCircle, LuSquare } from 'react-icons/lu';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  FORUM_POLL_MAX_OPTIONS,
  FORUM_POLL_MIN_OPTIONS,
  FORUM_POLL_OPTION_MAX_LENGTH,
  FORUM_POLL_QUESTION_MAX_LENGTH,
  type ForumPollDefinition,
} from '@/utils/forum-poll';

const readPoll = (element: HTMLElement): Partial<ForumPollDefinition> => {
  try {
    return JSON.parse(decodeURIComponent(element.getAttribute('data-poll') ?? '')) ?? {};
  } catch {
    return {};
  }
};

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    poll: {
      /** Adds the post's one poll, or removes it again */
      togglePoll: () => ReturnType;
    };
  }
}

/** Where the post's poll is, if it has one. */
export function findPoll(doc: ProseMirrorNode): { pos: number; size: number } | null {
  let poll: { pos: number; size: number } | null = null;
  doc.descendants((node, pos) => {
    if (node.type.name === 'poll') poll = { pos, size: node.nodeSize };
    return !poll;
  });
  return poll;
}

// Fields that read as the poll's text, like the rest of the post
const FIELD_CLASS = 'w-full min-w-0 bg-transparent outline-hidden placeholder:text-muted-foreground';

/**
 * The poll's question, options and choice, edited in place in the post. The toolbar's
 * poll button removes it.
 */
function PollEditor({ node, updateAttributes }: NodeViewProps) {
  const { question, options, multiple, closes_on } = node.attrs as ForumPollDefinition;
  const setOptions = (next: string[]) => updateAttributes({ options: next });
  const Marker = multiple ? LuSquare : LuCircle;

  return (
    <NodeViewWrapper className="not-prose my-3 space-y-2 rounded-md border bg-muted p-3">
      <input
        value={question}
        onChange={(event) => updateAttributes({ question: event.target.value })}
        placeholder="Question"
        aria-label="Poll question"
        maxLength={FORUM_POLL_QUESTION_MAX_LENGTH}
        className={`${FIELD_CLASS} font-semibold`}
      />
      {options.map((option, index) => (
        <div key={index} className="flex items-center gap-2 text-sm">
          <Marker className="h-3.5 w-3.5 shrink-0" />
          <input
            value={option}
            onChange={(event) => setOptions(options.map((other, i) => (i === index ? event.target.value : other)))}
            placeholder={`Option ${index + 1}`}
            aria-label={`Poll option ${index + 1}`}
            maxLength={FORUM_POLL_OPTION_MAX_LENGTH}
            className={FIELD_CLASS}
          />
          {options.length > FORUM_POLL_MIN_OPTIONS && (
            <button
              type="button"
              onClick={() => setOptions(options.filter((_, i) => i !== index))}
              title="Remove option"
              aria-label={`Remove option ${index + 1}`}
              className="shrink-0 text-muted-foreground hover:text-red-500 focus:outline-hidden"
            >
              <HiX className="h-4 w-4" />
            </button>
          )}
        </div>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        {options.length < FORUM_POLL_MAX_OPTIONS ? (
          <button type="button" onClick={() => setOptions([...options, ''])} className="hover:text-foreground">
            + option
          </button>
        ) : (
          <span />
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <label className="flex items-center gap-2">
            Last day
            <Input
              type="date"
              value={closes_on ?? ''}
              onChange={(event) => updateAttributes({ closes_on: event.target.value || null })}
              aria-label="Last day of the poll"
              // The block itself is bg-muted
              className="h-8 w-auto bg-background px-2 py-1 text-foreground"
            />
          </label>
          <label className="flex items-center gap-2">
            <Checkbox checked={multiple} onCheckedChange={(checked) => updateAttributes({ multiple: checked === true })} />
            Allow several choices
          </label>
        </div>
      </div>
    </NodeViewWrapper>
  );
}

/**
 * A forum poll as a block in the post. Saved as a figure holding the poll as URI-encoded JSON,
 * with the question and options as text inside it for where the HTML shows as it
 * is; the thread page puts the voting box in its place (utils/forum-poll.ts).
 */
export const ForumPollBlock = Node.create({
  name: 'poll',
  group: 'block',
  atom: true,
  // Clicks inside go to the fields, not to selecting the block
  selectable: false,

  addAttributes() {
    return {
      question: { default: '', rendered: false, parseHTML: (element) => String(readPoll(element).question ?? '') },
      options: {
        default: ['', ''],
        rendered: false,
        parseHTML: (element) => {
          const { options } = readPoll(element);
          return Array.isArray(options) ? options.map(String) : ['', ''];
        },
      },
      multiple: { default: false, rendered: false, parseHTML: (element) => readPoll(element).multiple === true },
      closes_on: { default: null, rendered: false, parseHTML: (element) => readPoll(element).closes_on ?? null },
    };
  },

  parseHTML() {
    return [{ tag: 'figure[data-type="poll"]' }];
  },

  renderHTML({ node }) {
    const { question, options, multiple, closes_on } = node.attrs as ForumPollDefinition;
    return [
      'figure',
      { 'data-type': 'poll', 'data-poll': encodeURIComponent(JSON.stringify({ question, options, multiple, ...(closes_on && { closes_on }) })) },
      ['p', ['strong', question]],
      ['ul', ...options.map((option) => ['li', option])],
    ];
  },

  addCommands() {
    return {
      togglePoll:
        () =>
        ({ state, commands, chain }) => {
          const poll = findPoll(state.doc);
          if (poll) return commands.deleteRange({ from: poll.pos, to: poll.pos + poll.size });
          // Never inside a list or quote: the thread page puts the voting box in the post's place for it
          const { from, to, $from } = state.selection;
          return chain()
            .insertContentAt($from.depth > 1 ? $from.after(1) : { from, to }, { type: this.name })
            .command(({ tr }) => {
              // The cursor goes below the poll. With nothing there, as in an empty post,
              // ProseMirror would select the whole post instead.
              const added = findPoll(tr.doc)!;
              const after = added.pos + added.size;
              if (after === tr.doc.content.size) tr.insert(after, state.schema.nodes.paragraph.create());
              tr.setSelection(TextSelection.near(tr.doc.resolve(after + 1)));
              return true;
            })
            .run();
        },
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(PollEditor);
  },
});
