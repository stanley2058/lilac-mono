import { Component, memo, type ReactNode } from "react";
import { isCostlyMarkdown } from "../costly-markdown";
import { createMarkdownSource, registerMarkdownSource } from "../markdown-source";

import { MarkdownWrapContext } from "./markdown-layout";
import MarkdownContent from "./MarkdownContent";

export class RichRenderBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; resetKey?: string },
  { failed: boolean; resetKey?: string }
> {
  override state = { failed: false };
  static getDerivedStateFromProps(props: { resetKey?: string }, state: { resetKey?: string }) {
    if (props.resetKey !== state.resetKey) return { failed: false, resetKey: props.resetKey };
    return null;
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export const Markdown = memo(function Markdown({
  text,
  wrap = false,
  preserveLineBreaks = false,
  sourcePositions = false,
}: {
  text: string;
  wrap?: boolean;
  preserveLineBreaks?: boolean;
  sourcePositions?: boolean;
}) {
  const plain = isCostlyMarkdown(text);
  const source = sourcePositions && !plain ? createMarkdownSource(text) : undefined;
  const register = (element: HTMLDivElement | null) => {
    if (element && source) registerMarkdownSource(element, source);
  };
  const fallback = <div className="markdown-source">{text}</div>;
  return (
    <div
      ref={register}
      className="markdown"
      data-wrap={wrap}
      data-markdown-source={source ? "" : undefined}
    >
      <MarkdownWrapContext value={wrap}>
        {plain ? (
          fallback
        ) : (
          <RichRenderBoundary resetKey={text} fallback={fallback}>
            <MarkdownContent text={text} preserveLineBreaks={preserveLineBreaks} source={source} />
          </RichRenderBoundary>
        )}
      </MarkdownWrapContext>
    </div>
  );
});
