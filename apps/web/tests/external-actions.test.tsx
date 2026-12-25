import { expect, test } from "bun:test";
import { ExternalMenuItems } from "../src/components/ExternalActions";
import type { DropdownMenuItem } from "../src/components/ui/dropdown-menu";
import { renderInWorkspace } from "./support/workspace";

const Item: typeof DropdownMenuItem = ({ disabled, children }) => (
  <button disabled={disabled}>{children}</button>
);

function refreshButton(open: boolean): string {
  const html = renderInWorkspace(
    <ExternalMenuItems
      threadId="external"
      thread={{ surface: "discord" }}
      open={open}
      Item={Item}
    />,
  );
  return html.match(/<button[^>]*>(?:(?!<button).)*Refresh<\/button>/)?.[0] ?? "";
}

test("only the open external conversation can refresh from its menu", () => {
  expect(refreshButton(true)).toStartWith("<button>");
  expect(refreshButton(false)).toStartWith('<button disabled="">');
});
