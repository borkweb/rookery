// perm.ts — which writes the page offers. A write control shows only when the board's permissions say true for it
// (R-PERM-2), so a read-only server (ROOKERY_READONLY, R-LOCAL-C1) shows none from the first render (R-UI-C9). While the
// board is still loading, nothing is offered. A refused write with read_only also turns every write off, as a fallback.
import { useEffect, useState } from 'react';
import { isReadOnly, onReadOnly } from './api';
import type { Board } from './types';

export type Perms = { write: boolean; resolve: boolean; readOnly: boolean };

export function permsOf(board: Pick<Board, 'permissions'> | null | undefined, refused: boolean): Perms {
  const p = board?.permissions;
  return {
    write: !refused && p?.write === true,
    resolve: !refused && p?.resolve === true,
    readOnly: refused || (p !== undefined && p.write !== true),
  };
}

// True once any write was refused with read_only.
export function useRefusedWrites(): boolean {
  const [refused, setRefused] = useState(isReadOnly);
  useEffect(() => onReadOnly(() => setRefused(true)), []);
  return refused;
}
