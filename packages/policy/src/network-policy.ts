import { KreeyaConfig } from '@kreeya/protocol'

export type NetworkToolName = 'web_search' | 'browse'

export interface NetworkRequest {
  tool: NetworkToolName
  /** Full outbound URL. Used for hardDeny/askCheckpoints matching and host extraction. */
  url: string
  /** Optional explicit host override (defaults to the URL hostname). */
  host?: string
  intentSummary?: string
}

export type NetworkPolicyDecision =
  | { action: 'allow'; reason: string }
  | { action: 'ask'; reason: string }
  | { action: 'deny'; reason: string }

function extractHosts(req: NetworkRequest): { host: string; hostname: string } | null {
  try {
    const parsed = new URL(req.url)
    const hostname = parsed.hostname.toLowerCase()
    const host = (req.host ?? parsed.host).toLowerCase()
    return { host, hostname }
  } catch {
    if (req.host && req.host.trim()) {
      const host = req.host.trim().toLowerCase()
      return { host, hostname: host }
    }
    return null
  }
}

function matchPattern(patterns: readonly string[], value: string): string | null {
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern).test(value)) return pattern
    } catch {
      // Invalid regex patterns cannot match; ignore them rather than crashing the policy.
    }
  }
  return null
}

/**
 * Pure, deterministic network egress policy. No classifier, no I/O.
 *
 * Rules in order:
 *   1. security.hardDeny regexes -> deny
 *   2. security.askCheckpoints regexes -> ask
 *   3. host in security.allowDomains -> allow
 *   4. tool === 'browse' and host in tools.browse.allowedSites -> allow
 *   5. otherwise ask, naming the host
 */
export function evaluateNetworkPolicy(
  cfg: KreeyaConfig,
  req: NetworkRequest,
): NetworkPolicyDecision {
  const hosts = extractHosts(req)
  if (!hosts) {
    return { action: 'deny', reason: `invalid network request URL: ${req.url}` }
  }
  const { host, hostname } = hosts
  const haystack = `${req.url}\n${host}`

  const hardDeny = matchPattern(cfg.security.hardDeny, haystack)
  if (hardDeny) {
    return { action: 'deny', reason: `matched hardDeny: ${hardDeny}` }
  }

  const checkpoint = matchPattern(cfg.security.askCheckpoints, haystack)
  if (checkpoint) {
    return { action: 'ask', reason: `matched checkpoint: ${checkpoint}` }
  }

  const allowDomains = cfg.security.allowDomains.map((d) => d.toLowerCase())
  if (allowDomains.includes(host) || allowDomains.includes(hostname)) {
    return { action: 'allow', reason: `host ${host} is in security.allowDomains` }
  }

  if (req.tool === 'browse') {
    const allowedSites = cfg.tools.browse.allowedSites.map((d) => d.toLowerCase())
    if (allowedSites.includes(host) || allowedSites.includes(hostname)) {
      return { action: 'allow', reason: `host ${host} is in tools.browse.allowedSites` }
    }
  }

  return { action: 'ask', reason: `network access to host ${host} requires approval` }
}

export type SearxngBaseUrlValidation =
  | { ok: true; url: URL }
  | { ok: false; reason: string }

/**
 * SSRF guard for the user-configured SearXNG base URL: https: is required, and http: is
 * only accepted for localhost/127.0.0.1 (and IPv6 loopback).
 */
export function validateSearxngBaseUrl(raw: string): SearxngBaseUrlValidation {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'searxngBaseUrl is not a valid URL' }
  }
  if (url.protocol === 'https:') {
    return { ok: true, url }
  }
  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') {
      return { ok: true, url }
    }
    return {
      ok: false,
      reason: 'searxngBaseUrl must use https: (http: is only allowed for localhost/127.0.0.1)',
    }
  }
  return {
    ok: false,
    reason: 'searxngBaseUrl must use https: (or http: for localhost/127.0.0.1)',
  }
}
