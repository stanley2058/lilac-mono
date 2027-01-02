import path from "node:path";

/** What a client asks a host to run, as far as production asks for it. */
export type HostProgram =
  | { readonly kind: "probe"; readonly hashes: readonly string[] }
  | { readonly kind: "upload"; readonly hash: string }
  | {
      readonly kind: "serve";
      readonly file: string;
      /** What the script prints when there is no such file. */
      readonly missing: string;
      readonly token: string;
      /** The runner ends when it has heard nothing for so long. */
      readonly livenessMs: number | undefined;
    };

const unquoted = (word = ""): string => word.replace(/^'|'$/gu, "");

/** Splits the arguments of `ssh` into the alias of the host and the words that the host gets. */
export function destinationOf(args: readonly string[]): {
  readonly alias: string;
  readonly words: readonly string[];
} {
  let at = 0;
  while (args[at]?.startsWith("-")) at += args[at] === "-o" ? 2 : 1;
  return { alias: args[at] ?? "", words: args.slice(at + 1) };
}

/** Knows the scripts in remote-runner-deploy.ts by what they do. Nothing for any other one. */
export function programOf(words: readonly string[]): HostProgram | undefined {
  const [shell, option, quoted, ...rest] = words;
  if (shell !== "sh" || option !== "-c") return undefined;
  const script = unquoted(quoted);
  if (script.includes('echo "platform ')) return { kind: "probe", hashes: rest.slice(1) };
  if (script.includes("mktemp ")) return { kind: "upload", hash: rest[1]! };
  const serve = /exec "\$0" serve(?: --liveness-ms (\d+))?/u.exec(script);
  if (!serve) return undefined;
  const token = rest[1]!;
  return {
    kind: "serve",
    file: unquoted(rest[0]),
    missing: /echo "([^"]+)" >&2/u.exec(script)![1]!.replace("$1", token),
    token,
    livenessMs: serve[1] === undefined ? undefined : Number(serve[1]),
  };
}

const PROBE = /CWD=\$\(printf '%s' '([^']*)' \| base64 -d\)/u;

/** What ssh-probe.sh prints, as a command that the model of the shell knows. */
export function translateProbe(script: string, home: string, name: string): string {
  if (!PROBE.test(script)) return script;
  const report = {
    ok: true,
    system: {
      uname: { s: "Linux", m: "x86_64", r: `line 1 on ${name}` },
      osRelease: { id: "debian", versionId: "13" },
      user: "agent",
      home,
      shell: "/bin/bash",
      pwd: home,
    },
    cwd: { attempted: "", used: home },
    git: { isRepo: false, topLevel: "", head: "", branch: "", statusPorcelain: "" },
    expectedTools: ["bash"],
    tools: { bash: { present: true, path: "/bin/bash", version: "5" } },
  };
  return `echo '${JSON.stringify(report)}'`;
}

export function runnersIn(home: string): string {
  return path.join(home, ".cache/lilac/remote-runner");
}
