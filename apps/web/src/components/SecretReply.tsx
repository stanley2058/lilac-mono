import { useEffect, useId, useRef, useState } from "react";
import {
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  LockKeyhole,
  PenLine,
  TextCursorInput,
  X,
} from "lucide-react";
import type {
  PendingSecretRequest,
  SecretField,
  SecretRequestAnswer,
} from "@stanley2058/lilac-client-protocol";
import { IconButton } from "./ui";
import { Button } from "./ui/button";
import { InputGroup, InputGroupInput } from "./ui/input-group";
import { LoadingSpinner } from "./ui/loading-spinner";

/** Takes the composer's place so a secret never enters a message draft. */
export function SecretReply({
  request,
  autoFocus,
  disabled,
  onAnswer,
  onExit,
}: {
  request: PendingSecretRequest;
  autoFocus?: boolean;
  disabled?: boolean;
  /** Resolves with an error message when the answer is not accepted. */
  onAnswer: (messageId: string, answer: SecretRequestAnswer) => Promise<string | undefined>;
  onExit: () => void;
}) {
  const { fields } = request.view;
  const form = useRef<HTMLFormElement>(null);
  const [values, setValues] = useState<ReadonlyMap<string, string>>(new Map());
  const [sending, setSending] = useState<SecretRequestAnswer["kind"]>();
  const [error, setError] = useState<string>();
  const locked = !!disabled || !!sending;
  const missing = fields.find((field) => !values.get(field.name));
  const focusField = (name: string) =>
    form.current?.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.focus();
  useEffect(() => {
    if (!autoFocus || window.matchMedia("(pointer: coarse)").matches) return;
    // Leave focus alone when the user is typing elsewhere.
    if (document.activeElement && document.activeElement !== document.body) return;
    form.current?.querySelector("input")?.focus();
  }, [autoFocus]);
  async function answer(value: SecretRequestAnswer) {
    setSending(value.kind);
    setError(undefined);
    const failure = await onAnswer(request.secretRequestId, value);
    // On success the request closes and this panel unmounts, so it stays busy until then.
    if (failure === undefined) return;
    setSending(undefined);
    setError(failure);
  }
  function save() {
    if (locked) return;
    if (missing) return focusField(missing.name);
    void answer({ kind: "save", values: Object.fromEntries(values) });
  }
  return (
    <form
      ref={form}
      data-ui="secret-reply"
      autoComplete="off"
      className="composer flex min-w-0 flex-col rounded-3xl p-2.5 text-input-foreground"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <div className="flex min-h-8 min-w-0 items-center gap-1 pl-1">
        <KeyRound aria-hidden="true" className="mr-1 size-4 shrink-0 text-primary" />
        <h3 className="m-0 min-w-0 flex-1 truncate text-sm font-medium">
          <span className="text-primary">Secret needed</span>
          <span className="text-foreground"> · {request.label}</span>
        </h3>
        <IconButton
          label="Write a message instead"
          className="size-7 shrink-0"
          disabled={!!sending}
          onClick={onExit}
        >
          <PenLine />
        </IconButton>
        <IconButton
          label="Decline secret request"
          tooltip="Decline"
          className="size-7 shrink-0"
          disabled={locked}
          onClick={() => void answer({ kind: "decline" })}
        >
          {sending === "decline" ? <LoadingSpinner size={14} /> : <X />}
        </IconButton>
      </div>
      <div className="max-h-[30dvh] overflow-y-auto px-1 pt-1">
        <p className="m-0 text-sm text-foreground whitespace-pre-wrap wrap-anywhere">
          {request.view.reason}
        </p>
        {request.view.url ? (
          <Button
            variant="link"
            nativeButton={false}
            className="h-7 max-w-full px-0"
            render={<a href={request.view.url} target="_blank" rel="noopener noreferrer" />}
          >
            <span className="truncate">Open {new URL(request.view.url).host}</span>
            <ExternalLink aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2 pt-2">
        {fields.map((field) => (
          <SecretFieldInput
            key={field.name}
            field={field}
            labelled={fields.length > 1}
            invalid={!!error}
            disabled={locked}
            value={values.get(field.name) ?? ""}
            onChange={(value) => setValues((current) => new Map(current).set(field.name, value))}
            onEnter={save}
          />
        ))}
      </div>
      <footer className="flex min-w-0 items-center gap-3 pt-2 pl-1">
        {error ? (
          <p role="alert" className="m-0 min-w-0 flex-1 text-sm text-danger wrap-anywhere">
            {error}
          </p>
        ) : (
          <p className="m-0 min-w-0 flex-1 text-xs text-muted-foreground text-pretty">
            Kept out of the chat. The agent's commands can read {fields.length > 1 ? "these" : "it"}{" "}
            for up to 24 hours.
          </p>
        )}
        <Button type="submit" className="h-9 rounded-full px-4" disabled={!!missing || locked}>
          {sending === "save" ? <LoadingSpinner /> : null}
          {fields.length > 1 || !fields[0]?.secret ? "Save" : "Save secret"}
        </Button>
      </footer>
    </form>
  );
}

function SecretFieldInput({
  field,
  labelled,
  invalid,
  disabled,
  value,
  onChange,
  onEnter,
}: {
  field: SecretField;
  labelled: boolean;
  invalid: boolean;
  disabled: boolean;
  value: string;
  onChange: (value: string) => void;
  onEnter: () => void;
}) {
  const [shown, setShown] = useState(false);
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label
        htmlFor={id}
        className={labelled ? "pl-1 text-xs font-medium text-muted-foreground" : "sr-only"}
      >
        {field.label}
      </label>
      <InputGroup className={`h-10 rounded-xl pl-3 ${field.secret ? "pr-1" : "pr-3"}`}>
        {field.secret ? (
          <LockKeyhole aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <TextCursorInput aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        )}
        <InputGroupInput
          id={id}
          name={field.name}
          type={field.secret && !shown ? "password" : "text"}
          aria-invalid={invalid || undefined}
          placeholder={labelled ? undefined : `Enter ${field.secret ? "secret" : field.label}`}
          // Keeps password managers from offering to store a value meant for the agent.
          autoComplete="off"
          data-1p-ignore=""
          data-bwignore=""
          data-lpignore="true"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={4096}
          disabled={disabled}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          // A disabled Save button blocks the form's own Enter, which should reach the next field.
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            onEnter();
          }}
        />
        {field.secret ? (
          <IconButton
            label={shown ? "Hide secret" : "Show secret"}
            className="size-7 shrink-0"
            onClick={() => setShown(!shown)}
          >
            {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </IconButton>
        ) : null}
      </InputGroup>
    </div>
  );
}
