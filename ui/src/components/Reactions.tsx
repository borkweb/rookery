// A message's reactions. When the board permits writes, the person toggles a reaction (POST .../reactions, with remove when
// the person already reacted), picks one from a small fixed set, or types one. A typed reaction is checked as the server
// checks it: 1 to 64 bytes of UTF-8 with no white space.
import { SmilePlus } from 'lucide-react';
import { type FormEvent, useContext, useState } from 'react';
import { seg } from '../api';
import { WroteContext } from '../hooks';
import type { Message } from '../types';
import { useWrite } from '../write';
import { FormError } from './ui';

export const EMOJI = ['👍', '👎', '🎉', '❤️', '👀', '✅', '🚀', '🤔'];
const PERSON = 'user';

// Why the server would refuse a reaction, or null when it would take it.
export function emojiProblem(s: string): string | null {
  if (!s) return 'Type a reaction.';
  if (/\s/.test(s)) return 'A reaction has no spaces.';
  if (new TextEncoder().encode(s).length > 64) return 'A reaction is at most 64 bytes.';
  return null;
}

export function Reactions({ m, edit }: { m: Message; edit: { board: string; onDone: () => void } | null }) {
  const entries = Object.entries(m.reactions);
  if (!edit) {
    if (!entries.length) return null;
    return (
      <ul className="reactions" aria-label="Reactions">
        {entries.map(([e, who]) => <li key={e} title={who.join(', ')}>{e} <span className="mono">{who.length}</span></li>)}
      </ul>
    );
  }
  return <ReactionEditor m={m} board={edit.board} onDone={edit.onDone} />;
}

function ReactionEditor({ m, board, onDone }: { m: Message; board: string; onDone: () => void }) {
  const w = useWrite();
  const wrote = useContext(WroteContext);
  const [picking, setPicking] = useState(false);
  const [typed, setTyped] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const path = `/boards/${seg(board)}/messages/${seg(m.id)}/reactions`;
  const mine = (e: string) => (m.reactions[e] ?? []).includes(PERSON);

  const react = async (emoji: string): Promise<boolean> => {
    const body = mine(emoji) ? { emoji, remove: true } : { emoji };
    try {
      if ((await w.send(path, body)) === undefined) return false;
    } catch { return false; }
    onDone();
    wrote();
    return true;
  };
  const pick = async (emoji: string) => { if (await react(emoji)) setPicking(false); };
  const submitTyped = async (e: FormEvent) => {
    e.preventDefault();
    const s = typed; // checked as typed: the server refuses white space, so the page does not trim it away
    const p = emojiProblem(s);
    setProblem(p);
    if (p) return;
    if (await react(s)) { setTyped(''); setPicking(false); }
  };

  return (
    <div className="reaction-editor">
      <ul className="reactions" aria-label="Reactions">
        {Object.entries(m.reactions).map(([e, who]) => (
          <li key={e}>
            <button type="button" className={`reaction${mine(e) ? ' mine' : ''}`} aria-pressed={mine(e)} title={who.join(', ')} disabled={w.busy}
              aria-label={`${e} ${who.length}${mine(e) ? ', remove yours' : ', add yours'}`} onClick={() => void react(e)}>
              {e} <span className="mono">{who.length}</span>
            </button>
          </li>
        ))}
        <li>
          <button type="button" className="chip-add" aria-expanded={picking} onClick={() => { setPicking(!picking); w.clear(); setProblem(null); }}>
            <SmilePlus size={12} aria-hidden="true" />React
          </button>
        </li>
      </ul>
      {picking ? (
        <form className="action-form inline-form" onSubmit={submitTyped} aria-label="Add a reaction">
          <div className="emoji-picks" role="group" aria-label="Reactions to pick">
            {EMOJI.map((e) => <button key={e} type="button" className={`reaction${mine(e) ? ' mine' : ''}`} aria-pressed={mine(e)} disabled={w.busy} onClick={() => void pick(e)}>{e}</button>)}
          </div>
          <div className="row2">
            <label className="grow">Or type one<input name="reaction" value={typed} onChange={(e) => { setTyped(e.target.value); setProblem(null); }} placeholder=":shipit:" autoComplete="off" /></label>
            <button type="submit" className="btn" disabled={w.busy || !typed}>Add</button>
          </div>
          {problem ? <div className="form-error" role="alert"><strong>{problem}</strong></div> : null}
        </form>
      ) : null}
      {w.error ? <FormError error={w.error} /> : null}
    </div>
  );
}
