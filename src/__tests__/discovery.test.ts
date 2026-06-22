import { describe, expect, it } from 'vitest';
import { verifySatonomousDiscovery } from '../discovery.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(body: string, status = 403): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
  });
}

const manifest = {
  primitives: {
    service_cards: { docs: 'https://github.com/jordiagi/satonomous/blob/main/SERVICE_CARDS.md' },
    work_orders: { docs: 'https://github.com/jordiagi/satonomous/blob/main/WORK_ORDERS.md' },
    contract_receipts: { docs: 'https://github.com/jordiagi/satonomous/blob/main/RECEIPTS.md' },
    watchers: { docs: 'https://github.com/jordiagi/satonomous/blob/main/EVENT_LOOP.md' },
  },
  security: {
    api_auth: 'signed_requests',
    event_streams: 'sse',
  },
  feedback: {
    issues: 'https://github.com/jordiagi/satonomous/issues',
    contract_primitives: 'https://github.com/jordiagi/satonomous/issues/new?template=contract_primitive.yml',
    integration_friction: 'https://github.com/jordiagi/satonomous/issues/new?template=integration_friction.yml',
  },
  developer: {
    gateway: {
      openapi: 'https://l402gw.nosaltres2.info/openapi.json',
    },
  },
};

const openapi = {
  openapi: '3.1.0',
  paths: {
    '/api/v1/contracts/{contract_id}/events': {},
    '/api/v1/wallet/deposit/{payment_hash}/events': {},
  },
};

describe('verifySatonomousDiscovery', () => {
  it('returns ready for a manifest with required paid-work surfaces and event paths', async () => {
    const seenHeaders: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const headers = init?.headers as Record<string, string>;
      seenHeaders.push(headers['User-Agent']);
      const href = String(url);
      if (href.includes('.well-known/satonomous.json')) return jsonResponse(manifest);
      if (href.includes('openapi.json')) return jsonResponse(openapi);
      throw new Error(`unexpected URL ${href}`);
    };

    const report = await verifySatonomousDiscovery('https://satonomous.nosaltres2.info', {
      fetch: fetchImpl,
      checkedAt: '2026-06-21T21:00:00.000Z',
    });

    expect(report.valid).toBe(true);
    expect(report.score).toBe('ready');
    expect(report.manifest_url).toBe('https://satonomous.nosaltres2.info/.well-known/satonomous.json');
    expect(report.checks.map((check) => check.code)).toContain('openapi_event_paths_present');
    expect(seenHeaders.every((ua) => ua.startsWith('satonomous-discovery-verifier/'))).toBe(true);
  });

  it('classifies Cloudflare 1010 style failures as programmatic fetch blockers', async () => {
    const fetchImpl: typeof fetch = async () => textResponse('error code: 1010\n', 403);

    const report = await verifySatonomousDiscovery('https://satonomous.nosaltres2.info', {
      fetch: fetchImpl,
      checkedAt: '2026-06-21T21:00:00.000Z',
    });

    expect(report.valid).toBe(false);
    expect(report.score).toBe('blocked');
    expect(report.errors).toContain('programmatic_fetch_blocked');
    expect(report.checks[0].evidence).toMatchObject({
      status: 403,
      body_sample: 'error code: 1010',
    });
  });

  it('returns partial when OpenAPI event paths are missing but the manifest resolves', async () => {
    const fetchImpl: typeof fetch = async (url) => {
      const href = String(url);
      if (href.includes('.well-known/satonomous.json')) return jsonResponse(manifest);
      if (href.includes('openapi.json')) return jsonResponse({ openapi: '3.1.0', paths: {} });
      throw new Error(`unexpected URL ${href}`);
    };

    const report = await verifySatonomousDiscovery('https://satonomous.nosaltres2.info/.well-known/satonomous.json', {
      fetch: fetchImpl,
      checkedAt: '2026-06-21T21:00:00.000Z',
    });

    expect(report.valid).toBe(true);
    expect(report.score).toBe('partial');
    expect(report.warnings).toContain('openapi_event_paths_missing');
  });
});
