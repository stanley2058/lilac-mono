import type { NativeDeploymentSettings } from "@stanley2058/lilac-client-protocol";
import { Skeleton } from "./ui/skeleton";
import { OptionSelect } from "./ui/option-select";

export type StreamingMode = NativeDeploymentSettings["outputStreaming"];
const options = [
  { value: "paragraph", label: "Paragraph" },
  { value: "complete", label: "Full" },
] as const;

export function StreamingModeSelect({
  value,
  disabled,
  onChange,
}: {
  value: StreamingMode | null;
  disabled?: boolean;
  onChange: (mode: StreamingMode) => void;
}) {
  return (
    <OptionSelect
      label="Response streaming"
      options={options}
      value={value}
      placeholder={<Skeleton role="status" aria-label="Loading" className="h-3 w-20" />}
      disabled={disabled}
      onChange={onChange}
    />
  );
}
