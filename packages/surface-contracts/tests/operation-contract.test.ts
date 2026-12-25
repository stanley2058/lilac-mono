import { expectTypeOf, it } from "bun:test";

import type { RequestContext as PluginRequestContext } from "@stanley2058/lilac-plugin-runtime";
import type { RequestContext as CoreRequestContext } from "../src/server-tool";
import type { RegisteredSurfacePlatform } from "../src/types";

it("keeps the registered platforms closed and the plugin request platform open", () => {
  expectTypeOf<RegisteredSurfacePlatform>().toEqualTypeOf<"discord" | "github" | "native">();
  expectTypeOf<
    NonNullable<PluginRequestContext["requestInitiator"]>["platform"]
  >().toEqualTypeOf<string>();
  expectTypeOf<
    NonNullable<CoreRequestContext["requestInitiator"]>["platform"]
  >().toEqualTypeOf<RegisteredSurfacePlatform>();
});
