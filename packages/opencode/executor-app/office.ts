// Where this app reaches the office's OpenCode server, and the office's folder as that server sees
// it. `office apps deploy` replaces this file with the values the selected OpenCode server gives; this
// copy holds the example server's, for type-checking. Don't edit it by hand.
export const origin = "http://host.docker.internal:49374";

/** The provider's credential host: Executor sends the password only to this host and port. */
export const host = "host.docker.internal:49374";

/** Session folders are under this one. */
export const officeDirectory = "/path/to/office";
