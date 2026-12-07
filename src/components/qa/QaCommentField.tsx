import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { accountOf } from '@/lib/mentionMatching';
import { mentionSuggestions } from '@/lib/mentions';
import { QA_MAX_COMMENT_MENTIONS } from '@/lib/qa/domain';
import type { User } from '@/types';
import { qaInput } from './QaFields';
import QaPersonBadge from './QaPersonBadge';

interface MentionRange { start: number; end: number; memberId: string }
export interface QaCommentDraft { body: string; mentions: MentionRange[] }
interface MentionQuery { start: number; end: number; text: string }

const MAX_COMMENT_LENGTH = 20_000;

function replaceDraftRange(draft: QaCommentDraft, start: number, end: number, text: string): QaCommentDraft {
  const shift = text.length - (end - start);
  const body = draft.body.slice(0, start) + text + draft.body.slice(end);
  return {
    body,
    mentions: draft.mentions.flatMap(mention => {
      if (mention.end <= start) return [mention];
      if (mention.start >= end) return [{ ...mention, start: mention.start + shift, end: mention.end + shift }];
      return [];
    }).filter(mention => !/[\p{L}\p{N}._%+-]/u.test(body[mention.start - 1] ?? '')
      && !/[\p{Script=Latin}\p{N}_]/u.test(body[mention.end] ?? '')),
  };
}

function applyTextareaEdit(draft: QaCommentDraft, body: string, caret: number): QaCommentDraft {
  let before = draft.body.length;
  let after = body.length;
  // Match the suffix only after the caret so deleting one of two identical
  // adjacent tags cannot preserve the identity of the deleted tag instead.
  while (before > 0 && after > caret && draft.body[before - 1] === body[after - 1]) {
    before--; after--;
  }
  let start = 0;
  while (start < before && start < after && draft.body[start] === body[start]) start++;
  return replaceDraftRange(draft, start, before, body.slice(start, after));
}

export default function QaCommentField({ draft, onChange, members, required, disabled }: {
  draft: QaCommentDraft;
  onChange: (draft: QaCommentDraft) => void;
  members: User[];
  required: boolean;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const nextCaret = useRef<number>();
  const activeOption = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState<MentionQuery | null>(null);
  const [selected, setSelected] = useState(0);
  const matches = !disabled && query ? mentionSuggestions(members, query.text) : [];
  const open = !disabled && !!query && members.length > 0 && (matches.length > 0 || !/\s/.test(query.text));
  const picked = new Set(draft.mentions.map(mention => mention.memberId));
  const suggestions = picked.size < QA_MAX_COMMENT_MENTIONS ? matches : matches.filter(person => picked.has(person.id));
  const selectedIndex = Math.min(selected, suggestions.length - 1);
  const listId = `${id}-mentions`;

  useLayoutEffect(() => {
    if (nextCaret.current === undefined) return;
    input.current?.focus();
    input.current?.setSelectionRange(nextCaret.current, nextCaret.current);
    nextCaret.current = undefined;
  }, [draft]);

  useLayoutEffect(() => {
    const option = activeOption.current;
    const list = option?.parentElement;
    if (!option || !list) return;
    const visible = list.getBoundingClientRect();
    const active = option.getBoundingClientRect();
    if (active.top < visible.top) list.scrollTop += active.top - visible.top;
    else if (active.bottom > visible.bottom) list.scrollTop += active.bottom - visible.bottom;
  }, [selectedIndex]);

  function findQuery(field: HTMLTextAreaElement, currentDraft = draft) {
    const end = field.selectionStart;
    const start = field.value.slice(0, end).lastIndexOf('@');
    const text = field.value.slice(start + 1, end);
    const canSuggest = start >= 0 && end === field.selectionEnd && text.length <= 100 && !/[\r\n]/.test(text)
      && !currentDraft.mentions.some(mention => mention.start === start)
      && !/[\p{L}\p{N}._%+-]/u.test(field.value[start - 1] ?? '');
    setQuery(canSuggest ? { start, end, text } : null);
    setSelected(0);
  }

  function pick(person: User) {
    const field = input.current;
    if (!query || !field || field.selectionStart !== query.end || field.selectionEnd !== query.end) return;
    const label = `@${person.name.trim()}`;
    const suffix = draft.body[query.end] === ' ' ? '' : ' ';
    const updated = replaceDraftRange(draft, query.start, query.end, label + suffix);
    if (updated.body.length > MAX_COMMENT_LENGTH) return;
    const end = query.start + label.length;
    updated.mentions.push({ start: query.start, end, memberId: person.id });
    nextCaret.current = end + 1;
    onChange(updated);
    setQuery(null);
  }

  return <div className="min-h-14 overflow-y-auto overscroll-contain">
    {open && <div id={listId} role={suggestions.length ? 'listbox' : undefined} aria-label={suggestions.length ? t('qa.commentMentionPicker') : undefined}
      className="mb-1 max-h-36 overflow-y-auto overscroll-contain rounded-lg border border-border bg-card py-1 shadow-sm">
      {suggestions.length === 0 && <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
        {matches.length ? t('qa.commentMentionLimit', { count: QA_MAX_COMMENT_MENTIONS }) : t('editor.noMembersFound')}
      </p>}
      {suggestions.map((person, index) => <button key={person.id} id={`${listId}-${index}`} type="button" tabIndex={-1}
        role="option" aria-selected={index === selectedIndex} ref={index === selectedIndex ? activeOption : undefined}
        className={`flex min-h-11 w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-accent md:min-h-8 [@media(pointer:coarse)]:min-h-11 ${index === selectedIndex ? 'bg-primary/10 text-primary' : ''}`}
        onMouseDown={event => event.preventDefault()} onClick={() => pick(person)}>
        <QaPersonBadge person={person} />
        {accountOf(person) && <span className="ml-auto truncate text-[10px] text-muted-foreground">{accountOf(person)}</span>}
      </button>)}
    </div>}
    <label htmlFor={id} className="block min-w-0 space-y-1 text-sm">
      <span className="font-medium">{t('qa.commentBody')}{required ? ' *' : ''}</span>
      <textarea ref={input} id={id} className={`${qaInput} resize-none`} rows={2} required={required}
        placeholder={members.length ? t('taskDetail.comments.newPlaceholder') : undefined}
        maxLength={MAX_COMMENT_LENGTH} value={draft.body} disabled={disabled}
        aria-autocomplete={members.length ? 'list' : undefined} aria-controls={suggestions.length ? listId : undefined}
        aria-activedescendant={selectedIndex >= 0 ? `${listId}-${selectedIndex}` : undefined}
        onBlur={() => setQuery(null)} onClick={() => setQuery(null)} onCompositionEnd={event => findQuery(event.currentTarget)}
        onChange={event => {
          const field = event.currentTarget;
          const edited = applyTextareaEdit(draft, field.value, field.selectionStart);
          onChange(edited);
          if ((event.nativeEvent as InputEvent).isComposing) setQuery(null);
          else findQuery(field, edited);
        }}
        onKeyDown={event => {
          if (!open || event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setQuery(null);
          } else if (selectedIndex >= 0 && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
            event.preventDefault();
            const step = event.key === 'ArrowUp' ? -1 : 1;
            setSelected((selectedIndex + step + suggestions.length) % suggestions.length);
          } else if (selectedIndex >= 0 && event.key === 'Enter') {
            event.preventDefault();
            pick(suggestions[selectedIndex]);
          } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
            setQuery(null);
          }
        }} />
    </label>
  </div>;
}
