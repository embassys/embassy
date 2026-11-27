/**
 * The made-up people that tests, examples and docs use (D234). Take a name,
 * handle or address from here rather than writing one, and never use a real
 * person's: the repository is public. Add a person here when a test needs one
 * more. Addresses are all at `example.com`, which the privacy check allows.
 */
export interface Person {
  /** The person's handle on a server. */
  readonly handle: string;
  /** Their display name. */
  readonly name: string;
  /** Their email address. */
  readonly email: string;
  /** Their phone, as a device's label. */
  readonly phone: string;
}

function person(handle: string, name: string): Person {
  const first = name.split(' ')[0];
  return { handle, name, email: `${handle}@example.com`, phone: `${first}'s iPhone` };
}

export const people = {
  kai: person('kai', 'Kai'),
  noor: person('noor', 'Noor Aziz'),
  riley: person('riley', 'Riley Chen'),
  max: person('max', 'Max Moreau'),
  ada: person('ada', 'Ada Okafor'),
  olive: person('olive', 'Olive Park'),
  ann: person('ann', 'Ann Lee'),
  bob: person('bob', 'Bob Silva'),
} as const satisfies Record<string, Person>;

/** The people in a fixed order, for a test that needs several. */
export const everyone: readonly Person[] = Object.values(people);
