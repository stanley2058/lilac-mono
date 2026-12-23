import { FakeGithub } from "../../e2e/harness";
import { unusedPort } from "../../../../../packages/event-bus/tests/helpers/unused-port";
import { withLane, type Finding, type Lane } from "./audit";

const REPO = "acme/widgets";
const SECRET = "stress-webhook-secret";

/** Gives a case a Core of its own that is connected to a GitHub with one issue. */
export async function withGithub(
  name: string,
  use: (
    lane: Lane,
    github: FakeGithub,
    findings: Finding[],
    ask: (text: string) => Promise<void>,
  ) => Promise<void>,
): Promise<Finding[]> {
  const github = new FakeGithub().start();
  const port = await unusedPort();
  github.addIssue({ repo: REPO, number: 1, title: "Crash", body: "It crashes.", author: "octo" });
  const ask = async (text: string) => {
    const { payload } = github.issueCommentCreated({
      repo: REPO,
      number: 1,
      author: "maintainer",
      association: "OWNER",
      body: `@${github.botLogin} ${text}`,
    });
    const url = `http://127.0.0.1:${port}/hooks/github`;
    await github.deliver({ url, secret: SECRET, event: "issue_comment", payload });
  };
  try {
    return await withLane(
      name,
      {
        env: {
          GITHUB_WEBHOOK_SECRET: SECRET,
          GITHUB_WEBHOOK_PORT: String(port),
          GITHUB_WEBHOOK_PATH: "/hooks/github",
        },
        prepare: (layout) => github.installApp(layout.dataDir),
      },
      (lane, findings) => use(lane, github, findings, ask),
    );
  } finally {
    await github.stop();
  }
}

/** The text of the comments without the marker of an agent and the link to the question. */
export function answersOn(github: FakeGithub): string[] {
  return github
    .commentsOn(REPO, 1)
    .filter((comment) => comment.user.login === github.botLogin)
    .map(({ body }) => body.replace(/^(?:<!--.*-->\n)+/u, "").replace(/^In reply to .*\n/u, ""));
}
