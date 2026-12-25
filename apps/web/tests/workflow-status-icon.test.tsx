import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkflowStatusIcon } from "../src/components/WorkflowStatusIcon";

test("a running workflow takes the size and color that its icon was given", () => {
  const large = renderToStaticMarkup(<WorkflowStatusIcon status="running" />);
  const small = renderToStaticMarkup(<WorkflowStatusIcon status="running" size={14} />);
  expect(small).toContain("text-primary");
  expect(small).toContain("14px");
  expect(large).toContain("16px");
});
