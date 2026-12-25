import type { ModelCatalog, ModelsDevRegistry } from "../../model-catalog-schema";

export function registryModelCatalog(registry: ModelsDevRegistry): ModelCatalog {
  return {
    providerIds: () => Object.keys(registry),
    provider: (id) => registry[id],
    model: (provider, id) => registry[provider]?.models[id],
    models: (provider) => Object.values(registry[provider]?.models ?? {}),
    modelIds: (provider) => Object.keys(registry[provider]?.models ?? {}),
  };
}
