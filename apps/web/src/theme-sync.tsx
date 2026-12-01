import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { NativeClient } from "@stanley2058/lilac-client";
import { useNativeOnline } from "./queries";
import { registerThemeReload, setInstalledThemes } from "./theme/theme";

const themesKey = ["appearance-themes"] as const;

/** Keeps the installed themes in step with Core. Renders nothing. */
export function ThemeSync({ client }: { client: NativeClient }) {
  const online = useNativeOnline(client);
  const queries = useQueryClient();
  const themes = useQuery({
    queryKey: themesKey,
    enabled: online,
    staleTime: Infinity,
    queryFn: ({ signal }) => client.rpc!.appearance.themes({}, { signal }),
  });
  useEffect(() => {
    if (themes.data) setInstalledThemes(themes.data.themes);
  }, [themes.data]);
  useEffect(() => {
    registerThemeReload(() => void queries.refetchQueries({ queryKey: themesKey }));
    return () => registerThemeReload(undefined);
  }, [queries]);
  return null;
}
