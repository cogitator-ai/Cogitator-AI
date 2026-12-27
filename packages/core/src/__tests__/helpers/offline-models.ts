import { getModelRegistry } from '@cogitator-ai/models';

/** Keeps the shared model registry on the catalogue bundled with it: nothing is downloaded or cached */
export function stayOffline(): void {
  getModelRegistry().initialize = async () => undefined;
}
