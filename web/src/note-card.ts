// What one of Threadbear's own notes shows as its pill on the line across the
// column and in the box it opens into: a kind (its icon and colour), a short
// headline, a few words after it, the whole sentence and the facts behind it.
// The Mac's copy is desktop/core/src/reducer/note_view.rs; Mike picked the
// look on 18 Dec 2026 (~/dev/me/misc/notes-mockups/l3-facts-row.html).
//
// The runner reads a note into a `noteCard` on its row. Older rows and notes
// relayed from other runners have only the sentence, so a note without one
// still gets a pill: its first clause, or its first words, and the whole
// sentence in the box. Tests: node --test web/src/note-card.test.ts
import { gapParts, type TurnGap } from './turns.ts';

const NOTE_KINDS = ['hibernate', 'wake', 'later', 'archive', 'inbox', 'schedule', 'login', 'folder', 'outside', 'saved', 'other'] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
type NoteFact = { label: string; value: string };

// As the backend sends it on a note row. A kind this page doesn't know yet
// draws as "other".
export type NoteCard = { kind: NoteKind; warning?: boolean; headline: string; detail?: string; facts?: NoteFact[] };

export type NoteView = {
  kind: NoteKind;
  warning: boolean;
  // The bold words on the pill: "Hibernating", "6 min later".
  headline: string;
  // The quieter words after it: "until 11:37 am", "Mine the repo finished".
  detail?: string;
  // The whole sentence, for the box.
  full: string;
  // What the sentence names, label over value in the box.
  facts: NoteFact[];
  // Whether opening it shows anything the pill doesn't.
  opens: boolean;
};

// The longest detail a pill shows before cutting it with "…".
const DETAIL_CHARS = 56;
// A first clause longer than this isn't a headline.
const HEADLINE_CHARS = 36;

const WARNINGS = ["Couldn't", "Didn't", 'Not ', "Can't", "Won't", 'Stopped this turn', "This thread's machine can't"];

export function noteView(text: string, card?: NoteCard): NoteView {
  const full = text.trim();
  const line = firstLine(full);
  const warns = WARNINGS.some((w) => line.replace(/’/g, "'").startsWith(w));
  const headline = card?.headline?.trim();
  if (card && headline) {
    const kind = NOTE_KINDS.includes(card.kind) ? card.kind : 'other';
    const detail = card.detail?.trim() ? clip(card.detail, DETAIL_CHARS) : undefined;
    const facts = (card.facts ?? []).map((f) => ({ label: f.label.trim(), value: f.value.trim() })).filter((f) => f.label && f.value);
    return finish({ kind, warning: !!card.warning || warns, headline, detail, full, facts });
  }
  const plain = line.replace(/\.+$/, '').trim();
  const colon = line.indexOf(': ');
  if (colon >= 0) {
    const head = line.slice(0, colon);
    const rest = line.slice(colon + 2);
    if (Array.from(head).length <= HEADLINE_CHARS && !head.includes('"') && rest.trim()) {
      return finish({ kind: 'other', warning: warns, headline: head, detail: clip(rest, DETAIL_CHARS), full, facts: [] });
    }
  }
  if (Array.from(plain).length <= HEADLINE_CHARS) return finish({ kind: 'other', warning: warns, headline: plain || full, full, facts: [] });
  return finish({ kind: 'other', warning: warns, headline: clip(plain, DETAIL_CHARS), full, facts: [] });
}

function finish(v: Omit<NoteView, 'opens'>): NoteView {
  const pill = v.detail ? `${v.headline} ${v.detail}` : v.headline;
  const sentence = v.full.replace(/\.+$/, '').trim();
  return { ...v, opens: v.facts.length > 0 || sentence !== pill };
}

// The wait between turns as a pill, the pair of Hibernating's moon: "6 min
// later", what woke it and when. It opens when more than one thing finished
// (each a fact) or the cause didn't fit.
export function gapView(gap: TurnGap): NoteView {
  const { time, cause } = gapParts(gap);
  const detail = cause ? clip(cause, DETAIL_CHARS) : undefined;
  const facts =
    gap.wokeBy.length > 1
      ? gap.wokeBy.map((t) => ({ label: t.kind === 'agent' ? 'Sub-agent' : 'Background job', value: firstLine(t.description) })).filter((f) => f.value)
      : [];
  const cut = !!cause && detail !== cause.replace(/\.+$/, '').trim();
  return { kind: 'later', warning: false, headline: time, detail, full: cause ? `${cause}.` : time, facts, opens: facts.length > 0 || cut };
}

// A schedule's folded message as a pill: its title, then the folded words.
// It has no box: a click opens the whole message.
export function scheduleTitle(title: string): string {
  return title.trim() ? clip(title, HEADLINE_CHARS) : 'Scheduled';
}

// The time on a pill: "9:02 am" today, "Thu 9:02 am" this week, "12 Dec"
// before that, as the Mac's `note_time`.
export function noteTime(at: string | undefined, now = new Date(), hour12 = usesTwelveHourClock()): string | undefined {
  const ms = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(ms)) return undefined;
  const when = new Date(ms);
  const days = Math.round((startOfDay(now) - startOfDay(when)) / 86_400_000);
  const clock = hour12
    ? `${when.getHours() % 12 || 12}:${pad(when.getMinutes())} ${when.getHours() < 12 ? 'am' : 'pm'}`
    : `${pad(when.getHours())}:${pad(when.getMinutes())}`;
  if (days === 0) return clock;
  if (days >= 1 && days < 7) return `${WEEKDAYS[when.getDay()]} ${clock}`;
  const date = `${when.getDate()} ${MONTHS[when.getMonth()]}`;
  return when.getFullYear() === now.getFullYear() ? date : `${date} ${when.getFullYear()}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function usesTwelveHourClock(): boolean {
  const cycle = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hourCycle;
  return cycle === 'h11' || cycle === 'h12';
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? ''
  );
}

// Cut to `chars`, back to the last whole word when there's one not too far
// back, with "…".
export function clip(text: string, chars: number): string {
  const t = text.trim().replace(/\.+$/, '').trim();
  const all = Array.from(t);
  if (all.length <= chars) return t;
  let cut = all.slice(0, chars).join('');
  const space = cut.lastIndexOf(' ');
  if (space > chars / 2) cut = cut.slice(0, space);
  return `${cut.replace(/[,;: ]+$/, '')}…`;
}
