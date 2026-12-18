import type { Member, PersonRef, PersonRosterItem } from '../types';

export function assignablePeople(people: PersonRosterItem[], members: Member[]) {
  if (!people.length) return members.map((m) => ({ personKey: 'u:' + m.userId, name: m.name }));
  return people.filter((p) => p.status === 'bound' || p.status === 'pending' || p.status === 'unbound');
}

export function personRef(key: string): PersonRef {
  return { kind: key.startsWith('e:') ? 'external' : 'user', id: key.slice(2) };
}
