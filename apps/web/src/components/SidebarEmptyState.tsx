import { MessageCirclePlus } from "lucide-react";
import { Button } from "./ui/button";

const messages = {
  archived: "No archived conversations",
  others: "No Discord or GitHub conversations",
};

export function SidebarEmptyState({ view }: { view: keyof typeof messages }) {
  return (
    <p className="flex h-full items-center justify-center p-3 text-center text-sm text-muted-foreground">
      {messages[view]}
    </p>
  );
}

export function SidebarNewThread({ onClick }: { onClick: () => void }) {
  return (
    <div className="flex h-full items-center justify-center p-3">
      <Button variant="secondary" size="lg" className="px-3.5" onClick={onClick}>
        <MessageCirclePlus />
        New conversation
      </Button>
    </div>
  );
}
