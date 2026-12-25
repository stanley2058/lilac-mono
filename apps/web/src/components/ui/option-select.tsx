import type { ReactNode } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";

export type SelectOption<Value extends string | number = string> = {
  readonly value: Value;
  readonly label: string;
  readonly disabled?: boolean;
};

export function OptionSelect<Value extends string | number>({
  id,
  label,
  options,
  value,
  placeholder,
  disabled,
  className,
  onChange,
}: {
  id?: string;
  label: string;
  options: readonly SelectOption<Value>[];
  value: Value | null;
  placeholder?: ReactNode;
  disabled?: boolean;
  className?: string;
  onChange: (value: Value) => void;
}) {
  return (
    <Select
      items={options}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger id={id} aria-label={label} className={className}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
