import { CONFIG_UI_KEY, type ConfigFieldUi } from "../config-schema";

export function configUi(ui: ConfigFieldUi): { [CONFIG_UI_KEY]: ConfigFieldUi } {
  return { [CONFIG_UI_KEY]: ui };
}
