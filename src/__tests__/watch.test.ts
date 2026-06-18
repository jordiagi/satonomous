import { afterEach, describe, it, expect, vi } from 'vitest';
import { L402Agent } from '../client.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function sseResponse(body: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function chunkedSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

describe('watchContract', () => {
  it('yields a snapshot event parsed from SSE', async () => {
    const snapshot = {
      type: 'snapshot',
      contractId: 'c1',
      data: { id: 'c1', status: 'funded', buyer_tenant_id: 'b', seller_tenant_id: 's' },
      timestamp: '2026-06-03T00:00:00Z',
    };
    const body = `retry: 5000\n\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse(body));

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const events = [];
    for await (const ev of agent.watchContract('c1')) {
      events.push(ev);
      if (events.length >= 1) break;
    }
    expect(events[0].type).toBe('snapshot');
    expect(events[0].source).toBe('sse');
    expect(events[0].contractId).toBe('c1');
    expect(events[0].data.id).toBe('c1');
    expect(events[0].data.status).toBe('funded');
  });

  it('parses snapshot delivered as multiple chunks', async () => {
    const snapshot = JSON.stringify({
      type: 'snapshot',
      contractId: 'c2',
      data: { id: 'c2', status: 'accepted' },
      timestamp: '2026-06-03T00:00:00Z',
    });
    // Split the SSE frame across chunk boundaries.
    const full = `retry: 5000\n\nevent: snapshot\ndata: ${snapshot}\n\n`;
    const split = [full.slice(0, 20), full.slice(20, 60), full.slice(60)];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(chunkedSseResponse(split));

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    let got: any = null;
    for await (const ev of agent.watchContract('c2')) {
      if (ev.type === 'snapshot') { got = ev; break; }
    }
    expect(got).toBeTruthy();
    expect(got.data.id).toBe('c2');
  });

  it('falls back to polling when gateway returns 404 for SSE', async () => {
    const contractAccepted = {
      id: 'c3',
      status: 'accepted',
      buyer_tenant_id: 'b',
      seller_tenant_id: 's',
      completed_at: null,
      released_at: null,
      disputed_at: null,
    };
    const contractReleased = { ...contractAccepted, status: 'released', released_at: '2026-06-03T01:00:00Z' };

    const fetchMock = vi.spyOn(globalThis, 'fetch')
      // SSE probe → 404
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        body: null,
        headers: { get: () => null },
        json: async () => ({ error: 'Not found' }),
      } as unknown as Response)
      // First poll → accepted
      .mockResolvedValueOnce({
        ok: true,
        json: async () => contractAccepted,
      } as Response)
      // Second poll → released (terminal, stops the generator)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => contractReleased,
      } as Response);

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const events: any[] = [];
    for await (const ev of agent.watchContract('c3', { pollIntervalMs: 1 })) {
      events.push(ev);
      if (events.length >= 5) break;
    }
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events[0].source).toBe('poll');
    expect(events[0].type).toBe('snapshot');
    expect(events[0].data.status).toBe('accepted');
    const released = events.find(e => e.data?.status === 'released');
    expect(released).toBeTruthy();
    expect(released.type).toBe('state_change');
    // SSE probe + at least 2 polls
    expect(fetchMock.mock.calls[0][0]).toContain('/events');
    expect(fetchMock.mock.calls[1][0]).not.toContain('/events');
  });

  it('AbortSignal aborts the generator', async () => {
    const encoder = new TextEncoder();
    // Stream that never closes on its own — emits snapshot then stalls.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `retry: 5000\n\nevent: snapshot\ndata: ${JSON.stringify({
              type: 'snapshot',
              contractId: 'c4',
              data: { id: 'c4', status: 'funded' },
              timestamp: 't',
            })}\n\n`
          )
        );
        // Never close.
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    );

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const ac = new AbortController();
    const collected: any[] = [];
    const work = (async () => {
      try {
        for await (const ev of agent.watchContract('c4', { signal: ac.signal })) {
          collected.push(ev);
          if (collected.length === 1) {
            // Got snapshot — now abort and ensure generator terminates.
            ac.abort();
          }
        }
      } catch (err: any) {
        // AbortError is acceptable.
        if (err?.name !== 'AbortError') throw err;
      }
    })();

    await Promise.race([
      work,
      new Promise((_, reject) => setTimeout(() => reject(new Error('generator did not terminate on abort')), 500)),
    ]);
    expect(collected.length).toBe(1);
    expect(collected[0].type).toBe('snapshot');
  });
});

describe('watchDeposit', () => {
  it('yields snapshot from SSE then terminates on paid state', async () => {
    const snapshot = {
      type: 'snapshot',
      paymentHash: 'hashY',
      data: { payment_hash: 'hashY', amount_sats: 500, status: 'paid', paid_at: '2026-06-03T01:00:00Z' },
      timestamp: '2026-06-03T00:00:00Z',
    };
    const body = `retry: 5000\n\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse(body));

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const events: any[] = [];
    for await (const ev of agent.watchDeposit('hashY')) {
      events.push(ev);
    }
    expect(events.length).toBe(1);
    expect(events[0].type).toBe('snapshot');
    expect(events[0].data.status).toBe('paid');
  });

  it('falls back to polling when SSE endpoint 404s', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        body: null,
        headers: { get: () => null },
        json: async () => ({ error: 'Not found' }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: 'pending', amount_sats: 100, paid_at: null }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: 'paid', amount_sats: 100, paid_at: '2026-06-03T02:00:00Z' }),
      } as Response);

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const events: any[] = [];
    for await (const ev of agent.watchDeposit('hashZ', { pollIntervalMs: 1 })) {
      events.push(ev);
    }
    expect(events[0].source).toBe('poll');
    expect(events.find(e => e.data?.status === 'paid')).toBeTruthy();
    expect(fetchMock.mock.calls[0][0]).toContain('/events');
  });
});

// Helpers shared by reconnect tests.
function sseResponseLocal(body: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

describe('watchContract: reconnect + Last-Event-ID', () => {
  it('captures event_id from id: field and resends as Last-Event-ID on reconnect', async () => {
    // First connection: emits one frame with id=5, then closes (mid-stream drop).
    const body1 =
      `retry: 5000\n\n` +
      `id: 5\nevent: state_change\ndata: ${JSON.stringify({
        type: 'state_change',
        contractId: 'c-rc',
        data: { id: 'c-rc', status: 'funded' },
        timestamp: 't1',
        event_id: 5,
      })}\n\n`;

    // Second connection (reconnect): emits a terminal state so the generator stops.
    const body2 =
      `id: 6\nevent: state_change\ndata: ${JSON.stringify({
        type: 'state_change',
        contractId: 'c-rc',
        data: { id: 'c-rc', status: 'released' },
        timestamp: 't2',
        event_id: 6,
      })}\n\n`;

    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(sseResponseLocal(body1))
      .mockResolvedValueOnce(sseResponseLocal(body2));

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const events: any[] = [];
    for await (const ev of agent.watchContract('c-rc', {
      baseReconnectDelayMs: 1,
      maxReconnectDelayMs: 5,
      maxReconnectAttempts: 3,
    })) {
      events.push(ev);
      if (events.length >= 5) break;
    }
    // Expect the first frame (state_change funded) then second (released, terminal).
    expect(events.length).toBe(2);
    expect(events[0].data.status).toBe('funded');
    expect(events[0].event_id).toBe('5');
    expect(events[1].data.status).toBe('released');

    // Two fetch calls total. The second one must carry Last-Event-ID: 5.
    expect(fetchMock.mock.calls.length).toBe(2);
    const secondInit = fetchMock.mock.calls[1][1] as RequestInit;
    const secondHeaders = secondInit.headers as Record<string, string>;
    expect(secondHeaders['Last-Event-ID']).toBe('5');
  });

  it('yields error event and stops after exhausting reconnect attempts', async () => {
    // All connections close immediately with no frames (simulating bad endpoint).
    const emptyResponse = () => sseResponseLocal('');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => emptyResponse());

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const events: any[] = [];
    for await (const ev of agent.watchContract('c-rc2', {
      baseReconnectDelayMs: 1,
      maxReconnectDelayMs: 2,
      maxReconnectAttempts: 2,
    })) {
      events.push(ev);
      if (events.length >= 5) break;
    }
    expect(events.length).toBe(1);
    expect(events[0].type).toBe('error');
    expect(events[0].data?.message).toMatch(/exhausted/);
    // initial + 2 reconnects = 3 fetch calls
    expect(fetchMock.mock.calls.length).toBe(3);
  });

  it('AbortSignal during reconnect backoff terminates the generator promptly', async () => {
    const emptyResponse = () => sseResponseLocal('');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => emptyResponse());

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const ac = new AbortController();
    const start = Date.now();
    const events: any[] = [];

    // Abort after 50ms; backoff is set high so abort must short-circuit.
    setTimeout(() => ac.abort(), 50);
    try {
      for await (const ev of agent.watchContract('c-rc3', {
        signal: ac.signal,
        baseReconnectDelayMs: 5_000,
        maxReconnectDelayMs: 5_000,
        maxReconnectAttempts: 10,
      })) {
        events.push(ev);
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') throw err;
    }
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1_000);
  });
});

describe('watchContract: state_change context fields', () => {
  it('lifts previous_status / via / reason from a state_change payload onto the event', async () => {
    const payload = {
      type: 'state_change',
      contractId: 'c-sc',
      data: {
        id: 'c-sc',
        status: 'disputed',
        previous_status: 'completed',
        via: 'buyer_dispute',
        reason: 'wrong color',
      },
      timestamp: '2026-06-03T00:00:00Z',
      event_id: 9,
    };
    const body = `id: 9\nevent: state_change\ndata: ${JSON.stringify(payload)}\n\n`;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponseLocal(body));

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const events: any[] = [];
    for await (const ev of agent.watchContract('c-sc', {
      baseReconnectDelayMs: 1,
      maxReconnectDelayMs: 2,
      maxReconnectAttempts: 0,
    })) {
      events.push(ev);
      if (events.length >= 1) break;
    }
    expect(events.length).toBe(1);
    const ev = events[0];
    expect(ev.type).toBe('state_change');
    expect(ev.previous_status).toBe('completed');
    expect(ev.via).toBe('buyer_dispute');
    expect(ev.reason).toBe('wrong color');
    // Original payload still available on data.
    expect(ev.data.previous_status).toBe('completed');
    expect(ev.data.status).toBe('disputed');
  });
});

describe('watchDeposit: state_change context fields', () => {
  it('lifts previous_status / via from a deposit state_change payload', async () => {
    const payload = {
      type: 'state_change',
      paymentHash: 'h-sc',
      data: {
        status: 'paid',
        previous_status: 'pending',
        via: 'webhook',
        amount_sats: 500,
        paid_at: '2026-06-03T01:00:00Z',
      },
      timestamp: '2026-06-03T01:00:00Z',
      event_id: 3,
    };
    const body = `id: 3\nevent: state_change\ndata: ${JSON.stringify(payload)}\n\n`;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponseLocal(body));

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const events: any[] = [];
    for await (const ev of agent.watchDeposit('h-sc', {
      baseReconnectDelayMs: 1,
      maxReconnectDelayMs: 2,
      maxReconnectAttempts: 0,
    })) {
      events.push(ev);
      if (events.length >= 1) break;
    }
    expect(events.length).toBeGreaterThanOrEqual(1);
    const ev = events[0];
    expect(ev.previous_status).toBe('pending');
    expect(ev.via).toBe('webhook');
    expect(ev.data.status).toBe('paid');
  });
});

describe('watchDeposit: reconnect + Last-Event-ID', () => {
  it('resends Last-Event-ID on reconnect for deposit stream', async () => {
    const body1 =
      `id: 11\nevent: state_change\ndata: ${JSON.stringify({
        paymentHash: 'h1',
        data: { status: 'pending', amount_sats: 200 },
        event_id: 11,
      })}\n\n`;
    const body2 =
      `id: 12\nevent: state_change\ndata: ${JSON.stringify({
        paymentHash: 'h1',
        data: { status: 'paid', amount_sats: 200, paid_at: 't' },
        event_id: 12,
      })}\n\n`;

    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(sseResponseLocal(body1))
      .mockResolvedValueOnce(sseResponseLocal(body2));

    const agent = new L402Agent({ apiKey: 'test', apiUrl: 'https://api.example.com' });
    const events: any[] = [];
    for await (const ev of agent.watchDeposit('h1', {
      baseReconnectDelayMs: 1,
      maxReconnectDelayMs: 5,
    })) {
      events.push(ev);
      if (events.length >= 5) break;
    }
    expect(events.length).toBe(2);
    expect(events[1].data.status).toBe('paid');
    expect(fetchMock.mock.calls.length).toBe(2);
    const secondInit = fetchMock.mock.calls[1][1] as RequestInit;
    const secondHeaders = secondInit.headers as Record<string, string>;
    expect(secondHeaders['Last-Event-ID']).toBe('11');
  });
});
