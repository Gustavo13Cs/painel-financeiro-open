/** Constructed only by the verified server session boundary. Never from form input. */
export type OwnerContext = Readonly<{ ownerId: string }>;
