import { join } from 'node:path';
import { getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createQuotaExtension } from './extension.ts';
import { loadQuotaAdaptersFromSettings, loadQuotaAliasesFromSettings, loadQuotaFooterWindows, loadQuotaRefresh, QuotaConfigError } from './config.ts';
import type { FooterWindows, RefreshConfig } from './config.ts';
import { createFileStore } from './query/store.ts';
import type { QuotaAdapter } from './query/types.ts';

export default function (pi: ExtensionAPI): void {
  let adapters: QuotaAdapter[] = [];
  let aliases: Record<string, string> = {};
  let footerWindows: FooterWindows | undefined;
  let refresh: RefreshConfig | undefined;
  try {
    // Quota provider bindings belong to the user's global Pi settings. Project
    // settings are intentionally not read here: a project must not redirect a
    // globally authenticated provider's credential to an account endpoint.
    const settings = SettingsManager.create(process.cwd(), getAgentDir(), {
      projectTrusted: false,
    }).getGlobalSettings() as unknown;
    adapters = loadQuotaAdaptersFromSettings(settings);
    aliases = loadQuotaAliasesFromSettings(settings);
    footerWindows = loadQuotaFooterWindows(settings);
    refresh = loadQuotaRefresh(settings);
  } catch {
    pi.on('session_start', (_event, ctx) => {
      if (ctx.hasUI) ctx.ui.notify(new QuotaConfigError().message, 'warning');
    });
  }
  // Invalid optional settings never disable the built-in Codex/Kimi/OpenCode Go adapters.
  createQuotaExtension({
    adapters, aliases, footerWindows,
    intervalMs: refresh?.intervalMs, providerIntervalMs: refresh?.providerIntervalMs, idleAfterMs: refresh?.idleAfterMs,
    // All Pi windows of this user share one query per account and interval.
    store: createFileStore(join(getAgentDir(), 'cache', 'pi-quota')),
  })(pi);
}
