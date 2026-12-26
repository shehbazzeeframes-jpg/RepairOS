/**
 * Product analytics (story §6.3 PB4, G27/G32), app pages only. Off unless NEXT_PUBLIC_POSTHOG_KEY is set at build time
 * and the shop hasn't opted out; posthog-js is loaded lazily, so pages without it never download the SDK.
 *
 * Privacy: no autocapture, manual page views with path templates (`/tickets/[id]`), no session recording, memory
 * persistence (no cookie, no localStorage: no consent banner needed, G27), `ip: false`, no external scripts, no
 * feature flags or surveys (our flags are server-side, G31). Only `ANALYTICS_EVENTS` with their exact properties are
 * sent; anything else is dropped. Distinct id = user id, group = shop id. Never blocks or throws.
 */
import { ANALYTICS_EVENTS, analyticsPathTemplate, type AnalyticsEvent, type AnalyticsProps } from '@repairos/contracts';

interface PostHogLike {
  capture(event: string, props?: Record<string, unknown>): unknown;
  identify(id: string): unknown;
  group(type: string, key: string): unknown;
  reset(): unknown;
  opt_out_capturing(): unknown;
}

let client: PostHogLike | null = null;
let loading: Promise<PostHogLike | null> | null = null;
let enabled = false;

const KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim() || '';
const HOST = process.env.NEXT_PUBLIC_POSTHOG_HOST?.trim() || 'https://eu.i.posthog.com';

/** Properties PostHog adds itself that could carry a real URL, referrer or device detail: removed before sending. */
const DROPPED_PROPERTIES = [
  '$current_url',
  '$pathname',
  '$host',
  '$referrer',
  '$referring_domain',
  '$initial_referrer',
  '$initial_referring_domain',
  '$initial_current_url',
  '$initial_pathname',
  '$ip',
  '$screen_height',
  '$screen_width',
  '$viewport_height',
  '$viewport_width',
];

export function analyticsConfigured(): boolean {
  return KEY !== '';
}

export interface AnalyticsIdentity {
  userId: string;
  shopId: string;
  /** Shop owner's "Share anonymous usage data" (PB4.4); `false` = no events for anyone in the shop. */
  shareUsageData: boolean;
}

/** PostHog init options (exported for the privacy test). */
export function posthogOptions() {
  return {
    api_host: HOST,
    autocapture: false,
    capture_pageview: false,
    capture_pageleave: false,
    capture_dead_clicks: false,
    capture_heatmaps: false,
    capture_performance: false,
    capture_exceptions: false,
    rageclick: false,
    disable_session_recording: true,
    disable_surveys: true,
    disable_product_tours: true,
    disable_conversations: true,
    disable_web_experiments: true,
    disable_external_dependency_loading: true,
    advanced_disable_flags: true,
    advanced_disable_feature_flags: true,
    persistence: 'memory' as const,
    disable_persistence: true,
    save_referrer: false,
    save_campaign_params: false,
    ip: false,
    mask_all_text: true,
    mask_all_element_attributes: true,
    person_profiles: 'identified_only' as const,
    property_denylist: DROPPED_PROPERTIES,
    before_send: (event: { event?: string; properties?: Record<string, unknown> } | null) => {
      if (!event) return null;
      const props = { ...(event.properties ?? {}) };
      for (const k of DROPPED_PROPERTIES) delete props[k];
      return { ...event, properties: props };
    },
  };
}

/** Called by `<Telemetry>` once /api/me is known (and again when the shop changes). */
export async function startAnalytics(identity: AnalyticsIdentity): Promise<void> {
  if (!KEY || typeof window === 'undefined') return;
  if (!identity.shareUsageData) {
    enabled = false;
    client?.opt_out_capturing();
    return;
  }
  loading ??= import('posthog-js')
    .then((m) => {
      const ph = m.default;
      ph.init(KEY, posthogOptions() as unknown as Parameters<typeof ph.init>[1]);
      return ph as unknown as PostHogLike;
    })
    .catch(() => null);
  client = await loading;
  if (!client) return;
  enabled = true;
  client.identify(identity.userId);
  client.group('shop', identity.shopId);
}

export function stopAnalytics(): void {
  enabled = false;
  client?.reset();
}

/** A manual page view with a path template. */
export function trackPageView(pathname: string): void {
  if (!enabled || !client) return;
  try {
    client.capture('$pageview', { path: analyticsPathTemplate(pathname) });
  } catch {
    // dropped silently (ad blockers, PostHog down)
  }
}

/** Sends one allow-listed event; unknown events or properties are dropped (never sent). */
export function track<E extends AnalyticsEvent>(event: E, props: AnalyticsProps<E>): boolean {
  const schema = ANALYTICS_EVENTS[event];
  if (!schema) return false;
  const parsed = schema.safeParse(props);
  if (!parsed.success) return false;
  if (!enabled || !client) return false;
  try {
    client.capture(event, parsed.data as Record<string, unknown>);
    return true;
  } catch {
    return false;
  }
}
