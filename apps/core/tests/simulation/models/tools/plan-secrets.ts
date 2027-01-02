import { kitOf, last, type Kit, type Script } from "./kits";
import { bash, read, type Maker } from "./plan";
import type { PromptedCall } from "./prompt";

export const ASK_SECRET = "request_secret";
const LOGIN = [
  { name: "account", label: "Account", secret: false },
  { name: "password", label: "Password", secret: true },
] as const;
export type Status = "saved" | "declined" | "cancelled" | "expired";
/** What the tool tells the model. */
export type SecretOutcome = {
  readonly status: Status;
  readonly files?: Readonly<Record<string, string>>;
};
type Files = NonNullable<SecretOutcome["files"]>;

/** Tells the card of each call from the others. */
export const cardOf = (id: string): string => `Secret of ${id}`;

/** What a call has led to, unless it was interrupted or has failed. */
export function outcomeOf(call: PromptedCall): SecretOutcome | undefined {
  const { toolName, output, isError, isInterrupted } = call;
  if (toolName !== ASK_SECRET || output === undefined || isError || isInterrupted) return undefined;
  return (JSON.parse(output) as { readonly value: SecretOutcome }).value;
}

const asks =
  (input: object = {}): Maker =>
  (id) => ({
    toolName: ASK_SECRET,
    input: { label: cardOf(id), reason: "The registry asks who publishes the package.", ...input },
  });
const ask = asks();
const askLogin = asks({ fields: LOGIN, url: "https://registry.example/tokens" });

const secretIn = (files: Files): string => files.secret ?? files.password!;
/** What a program makes of the value tells which one it got, without the value itself. */
const digests = (files: Files): Maker => {
  return (id) => bash(`echo '${id}'; sha256sum < ${secretIn(files)}`);
};
const signsIn = (files: Files): Maker => {
  const header = `Authorization: Bearer $(cat ${secretIn(files)})`;
  return (id) => bash(`echo '${id}'; curl -sH "${header}" https://registry.example/whoami`);
};
const prints = (files: Files): Maker => {
  const shown = Object.values(files).map((file) => `cat ${file}`);
  return (id) => bash(`echo '${id}'; ${shown.join("; ")}`);
};
const printsLater = (files: Files): Maker => {
  const command = `sleep 20; cat ${secretIn(files)}`;
  return (id) => bash(`echo '${id}'; ${command}`, { background: "await" });
};
const readsItself = (files: Files): readonly Maker[] => [
  () => read(secretIn(files)),
  () => ({ toolName: "grep", input: { pattern: "made", path: secretIn(files) } }),
];

const afterwards =
  (use: (files: Files) => readonly Maker[]) =>
  (done: readonly PromptedCall[]): readonly Maker[] => {
    const { files } = outcomeOf(last(done)) ?? {};
    return files ? use(files) : [];
  };

/** Asks its user for secrets, and does with them what the description of the tool allows, and what it does not. */
export function secretKit(known: () => Files | undefined): Kit {
  const scripts: Readonly<Record<string, Script>> = {
    "asks-and-uses": [() => [ask], afterwards((files) => [digests(files)])],
    "asks-for-a-login": [
      () => [askLogin],
      afterwards((files) => [signsIn(files)]),
      (done) => {
        const files = done.map(outcomeOf).find((outcome) => outcome?.files)?.files;
        return files ? [prints(files)] : [];
      },
    ],
    "asks-and-prints": [() => [ask], afterwards((files) => [prints(files)])],
    "asks-and-prints-later": [() => [ask], afterwards((files) => [printsLater(files)])],
    "asks-and-reads": [() => [ask], afterwards(readsItself)],
    "asks-twice-at-once": [() => [ask, askLogin]],
    "asks-beside-its-work": [() => [(id) => bash(`echo '${id}'; sleep 20`), ask]],
    "uses-an-earlier-one": [
      () => {
        const files = known();
        return [files ? digests(files) : ask];
      },
      afterwards((files) => [digests(files)]),
    ],
  };
  return kitOf(scripts, ["uses-an-earlier-one", "uses-an-earlier-one"]);
}
