import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { renderFooter } from './bar/quota.ts';
import type { FooterWindows } from './bar/quota.ts';
import { captureAllUsage, USAGE_ENTRY, usageCardComponent, usageLines, compactUsageLines } from './bar/card.ts';
import type { UsageCard } from './bar/card.ts';
import { QuotaController } from './query/controller.ts';
import { createJsonClient, createPostJsonClient } from './query/http.ts';
import { composeQuotaRegistry } from './query/settings.ts';
import type { ProviderAuth, QuotaAdapter, QuotaState } from './query/types.ts';
import type { SnapshotStore } from './query/store.ts';

export const STATUS_EVENT = 'quota-bar:state:v2';
const STATUS_KEY = 'quota-bar';
const USAGE_WIDGET = 'quota-bar:usage';
const REFRESHING_TEXT = 'Refreshing…';
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
export const SPINNER_INTERVAL_MS = 80;

export interface QuotaExtensionOptions {
  // Explicit adapters replace matching built-ins; duplicate explicit IDs are rejected.
  adapters?: readonly QuotaAdapter[];
  providers?: readonly string[]; // Extra configured quota providers to include in /usage
  aliases?: Record<string, string>; // alias provider → target provider; shares the target's account quota
  footer?: boolean; // false: query + /usage + structured events only
  footerWindows?: FooterWindows; // footer limit cap; default 2, 'all' shows every limit
  intervalMs?: number;
  providerIntervalMs?: Record<string, number>;
  idleAfterMs?: number; // pause background queries after this long without activity; 0/undefined = never
  timeoutMs?: number;
  store?: SnapshotStore; // share results across Pi windows; undefined = per-process only
}

export function createQuotaExtension(options: QuotaExtensionOptions = {}) {
  return (pi: ExtensionAPI): void => {
    // Settings are deliberate user bindings, so they take precedence over defaults.
    const { registry, aliases } = composeQuotaRegistry({ adapters: options.adapters, aliases: options.aliases });
    let current: ExtensionContext | undefined;
    let selectedProvider: string | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let lastStatus: string | undefined;
    let lastActivity = Date.now();
    const idle = () => !!options.idleAfterMs && Date.now() - lastActivity >= options.idleAfterMs;
    // Invalidates pending commands on model/session replacement or another /usage.
    let commandGeneration = 0;
    // Tracks whether /usage has already produced a snapshot in this runtime.
    let hasUsageSnapshot = false;

    pi.registerEntryRenderer<UsageCard>(USAGE_ENTRY, (entry, _options, theme) => {
      const paint = process.env.NO_COLOR !== undefined ? undefined
        : (tone: Parameters<typeof theme.fg>[0], text: string) => theme.fg(tone, text);
      return usageCardComponent(entry.data, paint);
    });

    const paintFooter = () => {
      if (!current?.hasUI || options.footer === false) return;
      try {
        const ctx = current;
        const paint = process.env.NO_COLOR !== undefined ? undefined
          : (tone: Parameters<typeof ctx.ui.theme.fg>[0], text: string) => ctx.ui.theme.fg(tone, text);
        const text = renderFooter(controller.state, paint, Date.now(), options.footerWindows) || undefined;
        if (text !== lastStatus) {
          ctx.ui.setStatus(STATUS_KEY, text);
          lastStatus = text;
        }
      } catch {
        // Stale session contexts must not keep a background polling loop alive.
        current = undefined;
        commandGeneration++;
        if (timer) clearInterval(timer);
        timer = undefined;
        controller.stop();
      }
    };

    const getJson = createJsonClient();
    const postJson = createPostJsonClient();

    const controller = new QuotaController({
      registry, getJson, postJson, intervalMs: options.intervalMs, timeoutMs: options.timeoutMs,
      providerIntervalMs: options.providerIntervalMs, store: options.store,
      onState(state) {
        paintFooter();
        pi.events.emit(STATUS_EVENT, state); // Structured data, no credentials or ANSI.
      },
    });

    const resolveAuth = (ctx: ExtensionContext) => async (provider: string): Promise<ProviderAuth | undefined> => {
      const resolved = await ctx.modelRegistry.getProviderAuth(provider);
      if (!resolved) return undefined;
      const headers: Record<string, string | undefined> = {};
      for (const [name, value] of Object.entries(resolved.auth.headers ?? {})) {
        if (typeof value === 'string') headers[name] = value;
      }
      const auth: ProviderAuth = { ...resolved.auth, headers };
      // Provider auth often has no endpoint. /usage also queries providers other
      // than the selected model, so resolve their configured model URL as well.
      const model = ctx.model?.provider === provider ? ctx.model
        : ctx.modelRegistry.getAll().find(model => model.provider === provider);
      if (model?.baseUrl) auth.baseUrl = model.baseUrl;
      return auth;
    };

    const refresh = (force = false): Promise<void> => {
      const ctx = current;
      if (!ctx?.hasUI) return Promise.resolve();
      return controller.refresh(resolveAuth(ctx), force);
    };

    const supportedProviders = (ctx: ExtensionContext): string[] => {
      const providers: string[] = [];
      const seen = new Set<string>();
      const add = (provider: string | undefined) => {
        if (provider && registry.get(provider) && !seen.has(provider)) {
          seen.add(provider);
          providers.push(provider);
        }
      };
      add(ctx.model?.provider);
      for (const adapter of registry.list()) add(adapter.provider);
      for (const provider of options.providers ?? []) add(provider);
      // An alias absorbed by its queried target gets no row of its own.
      return providers.filter(provider => aliases[provider] === undefined || !providers.includes(aliases[provider]));
    };

    const queryProvider = async (provider: string, getAuth: ReturnType<typeof resolveAuth>): Promise<QuotaState> => {
      const adapter = registry.get(provider);
      if (!adapter) return { kind: 'error', provider, label: provider, code: 'unsupported-auth' };
      if (provider === selectedProvider) {
        // The footer already owns this provider's lifecycle and cache; do not fork it.
        await controller.refresh(getAuth, true);
        return controller.state;
      }
      const scratch = new QuotaController({
        registry, getJson, postJson, intervalMs: options.intervalMs, timeoutMs: options.timeoutMs,
      providerIntervalMs: options.providerIntervalMs, store: options.store,
        onState() {},
      });
      scratch.select(provider);
      await scratch.refresh(getAuth, true);
      return scratch.state;
    };

    const bind = (ctx: ExtensionContext, select = false, provider = ctx.model?.provider) => {
      current = ctx;
      lastActivity = Date.now(); // Every bind comes from a session, model, turn or command event.
      if (!ctx.hasUI) return;
      if (select || provider !== selectedProvider) {
        commandGeneration++;
        if (ctx.mode === 'tui') ctx.ui.setWidget(USAGE_WIDGET, undefined);
        selectedProvider = provider;
        controller.select(provider);
      }
      void refresh();
    };

    pi.on('session_start', (_event, ctx) => {
      lastStatus = undefined;
      bind(ctx, true);
      if (timer) clearInterval(timer);
      if (ctx.hasUI) {
        timer = setInterval(() => {
          paintFooter(); // Local countdown/theme refresh, no extra HTTP request.
          // Controller throttles queries and applies error backoff; an idle session stops asking.
          if (!idle()) void refresh();
        }, 10000);
        timer.unref?.();
      }
    });
    pi.on('model_select', (event, ctx) => bind(ctx, true, event.model.provider));
    pi.on('turn_end', (_event, ctx) => bind(ctx));
    pi.on('agent_start', (_event, ctx) => bind(ctx));
    pi.on('session_shutdown', (_event, ctx) => {
      if (timer) clearInterval(timer);
      timer = undefined;
      current = undefined;
      selectedProvider = undefined;
      lastStatus = undefined;
      commandGeneration++;
      controller.stop();
      if (ctx.hasUI && ctx.mode === 'tui') ctx.ui.setWidget(USAGE_WIDGET, undefined);
      if (ctx.hasUI && options.footer !== false) ctx.ui.setStatus(STATUS_KEY, undefined);
    });

    pi.registerCommand('usage', {
      description: 'Show available quotas; use /usage --all to include provider errors',
      handler: async (args, ctx) => {
        if (!ctx.hasUI) return;
        bind(ctx);
        const generation = ++commandGeneration;
        let spinner: ReturnType<typeof setInterval> | undefined;
        if (ctx.mode === 'tui') {
          // Previous snapshots are already rendered in the transcript. Only add the
          // spinner here, otherwise refreshing duplicates the last grid in a widget.
          const label = hasUsageSnapshot ? REFRESHING_TEXT : 'Fetching quota…';
          let frame = 0;
          const paintSpinner = () => {
            if (!current || generation !== commandGeneration) return false;
            const spinnerLine = `${SPINNER_FRAMES[frame]} ${label}`;
            ctx.ui.setWidget(USAGE_WIDGET, (_tui, theme) => {
              const paint = process.env.NO_COLOR !== undefined ? undefined
                : (tone: Parameters<typeof theme.fg>[0], text: string) => theme.fg(tone, text);
              return {
                render(width: number): string[] {
                  if (width < spinnerLine.length) return [];
                  return [paint ? paint('dim', spinnerLine) : spinnerLine];
                },
                invalidate() {},
              };
            });
            return true;
          };
          paintSpinner();
          spinner = setInterval(() => {
            frame = (frame + 1) % SPINNER_FRAMES.length;
            if (!paintSpinner() && spinner) { clearInterval(spinner); spinner = undefined; }
          }, SPINNER_INTERVAL_MS);
          spinner.unref?.();
        }
        try {
          const getAuth = resolveAuth(ctx);
          const providers = supportedProviders(ctx);
          const states = await Promise.all(providers.map(provider => queryProvider(provider, getAuth)));
          // The session's own provider always leads, whatever its health looks like.
          const currentProvider = ctx.model?.provider;
          // An alias session pins and stars the target's folded row instead.
          const canonicalProvider = currentProvider === undefined ? undefined : (aliases[currentProvider] ?? currentProvider);
          const ordered = states
            .map((state, index) => ({ state, index }))
            .sort((a, b) => {
              const pinned = (item: { state: QuotaState }) => {
                if (currentProvider === undefined || !('provider' in item.state)) return 1;
                const provider = item.state.provider;
                return provider === currentProvider || provider === canonicalProvider ? 0 : 1;
              };
              const rank = (state: QuotaState) => state.kind === 'error' ? 3
                : state.kind === 'ready' && state.snapshot.limits.length > 0 ? 1
                : 2;
              return pinned(a) - pinned(b) || rank(a.state) - rank(b.state) || a.index - b.index;
            })
            .map(item => item.state);
          // Never append via a stale Pi runtime, or label a replacement model's data
          // as the result of the original command. A newer command owns its result.
          if (!current || generation !== commandGeneration) return;
          const visibleStates = args.trim() === '--all'
            ? ordered : ordered.filter(state => state.kind === 'ready');
          const card = captureAllUsage(visibleStates, Date.now(), canonicalProvider);
          hasUsageSnapshot = true;
          pi.appendEntry<UsageCard>(USAGE_ENTRY, card);
          // Custom entry renderers are TUI-only; RPC clients still get readable output.
          // No markdown fence: paseo routes notify to a plain-text Notification
          // component (no markdown), so fence markers would show literally. The
          // compact layout works as preserved-whitespace plain text on its own.
          if (ctx.mode !== 'tui') {
            ctx.ui.notify(compactUsageLines(card, undefined).join('\n'), 'info');
          }
        } finally {
          if (spinner) { clearInterval(spinner); spinner = undefined; }
          // An older request must not clear a newer command's loading indicator.
          if (current && generation === commandGeneration && ctx.mode === 'tui') {
            ctx.ui.setWidget(USAGE_WIDGET, undefined);
          }
        }
      },
    });
  };
}
