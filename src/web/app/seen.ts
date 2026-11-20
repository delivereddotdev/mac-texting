const key = (contactId: number) => `seen:${contactId}`;

export function markSeen(contactId: number, lastActivityAt: string) {
  try {
    localStorage.setItem(key(contactId), lastActivityAt);
  } catch {}
}

export function movedSinceSeen(contactId: number, lastActivityAt: string): boolean {
  try {
    const seen = localStorage.getItem(key(contactId));
    return seen === null || Date.parse(lastActivityAt) > Date.parse(seen);
  } catch {
    return false;
  }
}
