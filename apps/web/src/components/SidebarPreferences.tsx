import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SidebarPreferences as Preferences } from "@stanley2058/lilac-client-protocol";
import { refreshSidebar, sidebarPreferencesOptions } from "../sidebar-queries";
import { defaultAutoSettleDays } from "../thread-metadata";
import { useWorkspace } from "../workspace-context";
import { useNativeOnline } from "../queries";
import { OptionSelect } from "./ui/option-select";
import { ErrorNotice } from "./ui";
const intervals = [
  { value: 1, label: "1 day" },
  { value: 3, label: "3 days" },
  { value: 5, label: "5 days" },
  { value: 7, label: "1 week" },
  { value: 30, label: "1 month" },
] satisfies { value: Preferences["autoSettleDays"]; label: string }[];
export function SidebarPreferences() {
  const { client } = useWorkspace();
  const online = useNativeOnline(client);
  const queries = useQueryClient();
  const options = sidebarPreferencesOptions(client, online);
  const preferences = useQuery(options);
  const update = useMutation({
    mutationFn: (value: Preferences) => client.rpc!.sidebar.configure(value),
    onMutate: () => queries.cancelQueries({ queryKey: options.queryKey }),
    onSuccess: (value) => {
      queries.setQueryData(options.queryKey, value);
      void refreshSidebar(queries);
    },
  });
  const current = update.isPending
    ? update.variables.autoSettleDays
    : (preferences.data?.autoSettleDays ?? defaultAutoSettleDays);
  return (
    <>
      <div className="settings-row flex items-start justify-between gap-6 mb-8">
        <div className="settings-row-description min-w-0">
          <span>Auto-settle inactive conversations</span>
          <p className="muted text-muted-foreground">
            Pinned conversations stay pinned. New activity moves settled conversations back to
            Active. Saved to your account across devices.
          </p>
        </div>
        <OptionSelect
          label="Auto-settle inactive conversations"
          options={intervals}
          value={current}
          disabled={!online || update.isPending || !preferences.data}
          onChange={(autoSettleDays) => update.mutate({ autoSettleDays })}
        />
      </div>

      <ErrorNotice message={(update.error ?? preferences.error)?.message} />
    </>
  );
}
