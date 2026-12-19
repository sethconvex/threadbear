// Threadbear's own notes in a transcript, as the Mac draws them
// (desktop/gpui/src/rows/note.rs): a pill on a thin line across the column,
// with the note's icon in its colour, a bold headline, a few quieter words
// and the time. Clicked, the line bends down round a box under the pill
// holding the whole sentence and what it names side by side. It springs open
// with a little overshoot and the icon gives a small rock (a shake for a
// warning); with reduced motion it just opens. What a note says comes from
// note-card.ts; the look and motion are in styles.css under "Notes".
import { useId, useState, type ReactNode } from 'react';
import type { NoteKind, NoteView } from './note-card';
import * as Icon from './icons';

const ICONS: Record<NoteKind, () => ReactNode> = {
  hibernate: Icon.Moon,
  schedule: Icon.CalendarClock,
  wake: Icon.Sun,
  later: Icon.Clock,
  archive: Icon.Archive,
  inbox: Icon.Inbox,
  login: Icon.Key,
  folder: Icon.Folder,
  outside: Icon.Envelope,
  saved: Icon.Copy,
  other: Icon.Info,
};

function PillWords({ view, time, chevron }: { view: Pick<NoteView, 'kind' | 'warning' | 'headline' | 'detail'>; time?: string; chevron: boolean }) {
  const Glyph = view.warning ? Icon.Warning : ICONS[view.kind];
  return (
    <>
      <span className="note-ic">
        <Glyph />
      </span>
      <span className="note-head">{view.headline}</span>
      {view.detail ? <span className="note-detail">{view.detail}</span> : null}
      {time ? <span className="note-time">· {time}</span> : null}
      {chevron ? <Icon.Chevron className="note-chev" /> : null}
    </>
  );
}

function spoken(view: Pick<NoteView, 'headline' | 'detail'>, time?: string): string {
  return [view.headline, view.detail].filter(Boolean).join(' ') + (time ? `, ${time}` : '');
}

function rowClass(view: Pick<NoteView, 'kind' | 'warning'>, open = false): string {
  return `note-row k-${view.kind}${view.warning ? ' warn' : ''}${open ? ' open' : ''}`;
}

// A note, or the wait between two turns: the pill, and the box it opens into
// when that shows more than the pill.
export function NoteRow({ view, time }: { view: NoteView; time?: string }) {
  const [open, setOpen] = useState(false);
  const boxId = useId();
  const shown = view.opens && open;
  return (
    <div className={rowClass(view, shown)}>
      <div className="note-seam">
        <div className="note-lg">
          {view.opens ? (
            <button
              type="button"
              className="note-pill"
              aria-expanded={shown}
              aria-controls={boxId}
              aria-label={spoken(view, time)}
              title={shown ? 'Hide the details' : 'Show the details'}
              onClick={() => setOpen((was) => !was)}
            >
              <PillWords view={view} time={time} chevron />
            </button>
          ) : (
            <div className="note-pill" role="note" aria-label={spoken(view, time)} title={view.full}>
              <PillWords view={view} time={time} chevron={false} />
            </div>
          )}
        </div>
        {view.opens ? (
          <div className="note-body" id={boxId} aria-hidden={!shown}>
            <div>
              <div className="note-in">
                <p className="note-full">{view.full}</p>
                {view.facts.length ? (
                  <dl className="note-facts">
                    {view.facts.map((f, i) => (
                      <div key={i} className="note-fact">
                        <dt>{f.label}</dt>
                        <dd>{f.value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// A schedule's folded message as a pill on the line: its title, the folded
// words and the time. It has no box of its own: a click opens the whole
// message in its place.
export function SchedulePill({ title, gist, time, onOpen }: { title: string; gist: string; time?: string; onOpen: () => void }) {
  const view = { kind: 'schedule', warning: false, headline: title, detail: gist || undefined } as const;
  return (
    <div className={rowClass(view)}>
      <div className="note-seam">
        <div className="note-lg">
          <button type="button" className="note-pill" aria-label={`${spoken(view, time)}. Show the whole message`} title="Show the whole message" onClick={onOpen}>
            <PillWords view={view} time={time} chevron />
          </button>
        </div>
      </div>
    </div>
  );
}
