'use client';

import { Node, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { LuPlus, LuX } from 'react-icons/lu';
import { Button } from '@/components/ui/button';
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

/** The poll's question, options and choice, edited in place in the post. */
function PollEditor({ node, updateAttributes, deleteNode }: NodeViewProps) {
  const { question, options, multiple } = node.attrs as ForumPollDefinition;
  const setOptions = (next: string[]) => updateAttributes({ options: next });

  return (
    <NodeViewWrapper contentEditable={false} className="not-prose my-3 space-y-2 rounded-md border bg-muted p-3">
      <div className="flex items-center justify-between">
        <span className="font-semibold">Poll</span>
        <Button type="button" variant="ghost" size="sm" onClick={deleteNode}>
          Remove
        </Button>
      </div>
      {/* As wide as the options, which have a remove button beside them */}
      <div className="flex items-center gap-2">
        <Input
          value={question}
          onChange={(event) => updateAttributes({ question: event.target.value })}
          placeholder="Question"
          aria-label="Poll question"
          maxLength={FORUM_POLL_QUESTION_MAX_LENGTH}
        />
        <span className="w-9 shrink-0" />
      </div>
      {options.map((option, index) => (
        <div key={index} className="flex items-center gap-2">
          <Input
            value={option}
            onChange={(event) => setOptions(options.map((other, i) => (i === index ? event.target.value : other)))}
            placeholder={`Option ${index + 1}`}
            aria-label={`Poll option ${index + 1}`}
            maxLength={FORUM_POLL_OPTION_MAX_LENGTH}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-9 shrink-0 p-0"
            onClick={() => setOptions(options.filter((_, i) => i !== index))}
            disabled={options.length <= FORUM_POLL_MIN_OPTIONS}
            title="Remove option"
            aria-label={`Remove option ${index + 1}`}
          >
            <LuX className="h-4 w-4" />
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setOptions([...options, ''])}
          disabled={options.length >= FORUM_POLL_MAX_OPTIONS}
        >
          <LuPlus className="mr-1 h-4 w-4" /> Add option
        </Button>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={multiple} onCheckedChange={(checked) => updateAttributes({ multiple: checked === true })} />
          Allow several choices
        </label>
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
    };
  },

  parseHTML() {
    return [{ tag: 'figure[data-type="poll"]' }];
  },

  renderHTML({ node }) {
    const { question, options, multiple } = node.attrs as ForumPollDefinition;
    return [
      'figure',
      { 'data-type': 'poll', 'data-poll': encodeURIComponent(JSON.stringify({ question, options, multiple })) },
      ['p', ['strong', question]],
      ['ul', ...options.map((option) => ['li', option])],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(PollEditor);
  },
});
