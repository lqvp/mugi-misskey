/**
 * mugi DSH plugin — native Misskey tools for the mugi agent.
 *
 * The plugin keeps the same ledger.json and affinity.json files as mk.py and
 * reads MISSKEY_HOST / MISSKEY_TOKEN / MISSKEY_OWNER_ID / MISSKEY_OWNER_ACCOUNT
 * from the Harness environment. It is a Host-only bundle and registers only
 * tools, so it works in the headless mugi profile.
 */
import { createMisskeyClient, createSettings } from './lib/misskey.js';
import { buildMugiTools } from './lib/tools.js';

export const name = 'mugi-dsh-plugin';
export const inject = ['tools'];

function liveConfig(config) {
  return typeof config?.get === 'function' ? config.get() : (config ?? {});
}

export async function apply(ctx, config = {}) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools');
  const settings = createSettings(liveConfig(config));
  const client = createMisskeyClient(settings);
  const tools = buildMugiTools({ defineTool, client });
  return ctx.effect(() => {
    const disposers = tools.map((tool) => ctx.tools.register(tool));
    return () => {
      for (const dispose of disposers) {
        if (typeof dispose === 'function') dispose();
      }
    };
  });
}
