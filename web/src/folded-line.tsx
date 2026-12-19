import type { Folded } from './folded-message';
import { go, threadPath } from './route';
import * as Icon from './icons';
import { noteTime, scheduleTitle } from './note-card';
import { SchedulePill } from './note-pill';

// A schedule's or another thread's message as one line (folded-message.ts).
// A schedule's is a pill on a line, as Threadbear's notes are: its calendar,
// title, the gist and the time. Another thread's is its arrow, the sending
// thread's chip (opening that thread when it's one of Mike's here), the gist
// and a chevron. A click shows the whole card. fullId: the whole id for an
// id's start, if it's known; at: when it came.
export function FoldedLine({ folded, onOpen, fullId, at }: { folded: Folded; onOpen: () => void; fullId: (id: string) => string | undefined; at?: string }) {
  if (folded.kind === 'schedule') return <SchedulePill title={scheduleTitle(folded.title)} gist={folded.gist} time={noteTime(at)} onOpen={onOpen} />;
  const id = fullId(folded.threadId);
  const name = folded.title || folded.threadId;
  return (
    <div
      className="folded-msg"
      role="button"
      tabIndex={0}
      title="Show the whole message"
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        onOpen();
      }}
    >
      <span className="folded-msg-icon">
        <Icon.TurnDownRight />
      </span>
      {id ? (
        <a
          className="folded-msg-name thread-chip"
          href={threadPath(id)}
          title={`Open ${name}`}
          onClick={(e) => {
            e.stopPropagation();
            if (e.metaKey || e.ctrlKey) return;
            e.preventDefault();
            go(threadPath(id));
          }}
        >
          {name}
        </a>
      ) : (
        <span className="folded-msg-name thread-chip">{name}</span>
      )}
      {folded.gist ? <span className="folded-msg-gist">{folded.gist}</span> : null}
      <Icon.Chevron className="folded-msg-chev" />
    </div>
  );
}
