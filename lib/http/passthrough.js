'use strict';

const http = require('node:http');
const https = require('node:https');
const { randomUUID } = require('node:crypto');
const { readProxyBody, parseJsonBody } = require('./body');
const { isLoopbackHost, isCrossSiteRequest, isJsonRequest } = require('./local-access');
const { prepareRoundHistory, limitedProvider } = require('../proxy/round-history');

const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade'];

function endToEndHeaders(headers) {
  const excluded = new Set([...HOP_HEADERS,
    ...String(headers.connection || '').toLowerCase().split(',').map(value => value.trim())]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !excluded.has(name.toLowerCase()) && !name.toLowerCase().startsWith('x-mixrouter-')));
}

function imageWire(url) {
  if (/\/responses\/?$/.test(url.pathname)) return 'responses';
  if (/\/chat\/completions\/?$/.test(url.pathname)) return 'chat';
  if (/\/messages\/?$/.test(url.pathname)) return 'anthropic';
  if (/:(?:streamGenerateContent|generateContent)$/.test(url.pathname)) return 'gemini';
  return '';
}

// A client-owned destination never enters model selection, summarization or retries.
function createPassthroughHandler({ BODY_LIMIT, BODY_DRAIN_EXTRA, BODY_DRAIN_MS, TOTAL_DEADLINE_MS,
  slimImages, imageCompressionJob, transportAgent, activeRequests, appendLog }) {
  return function passthrough(req, res) {
    const fail = (status, message) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'passthrough_error', message } }));
    };
    if (!isLoopbackHost(req.headers.host) || isCrossSiteRequest(req)) return fail(403, 'Local requests only');
    if (req.method !== 'POST') return fail(405, 'POST required');
    if (!isJsonRequest(req)) return fail(415, 'Content-Type must be application/json');
    if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')
      return fail(415, 'Encoded request bodies are not supported');

    let upstream;
    try {
      upstream = new URL(req.headers['x-mixrouter-upstream']);
      if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password || upstream.hash)
        throw new Error('invalid destination');
      const local = /^(localhost|.*\.localhost|127(?:\.\d+){3}|\[::1\])$/i.test(upstream.hostname);
      if (local && Number(upstream.port || (upstream.protocol === 'https:' ? 443 : 80)) === req.socket.localPort)
        throw new Error('recursive destination');
    } catch {
      return fail(400, 'A valid non-recursive x-mixrouter-upstream URL is required');
    }

    readProxyBody(req, res, {
      limit: BODY_LIMIT, drainExtra: BODY_DRAIN_EXTRA, drainMs: BODY_DRAIN_MS,
      onTooLarge: () => fail(413, 'Request body exceeds the proxy limit'),
      onDrainAbort() {}, onDrainTimeout() {},
    }, (raw, size) => {
      let body;
      try {
        body = parseJsonBody(raw, { proxy: true, invalid: message => new Error(message) });
      } catch (error) {
        return fail(400, error.message);
      }
      const started = Date.now();
      const wire = imageWire(upstream);
      const model = String(body.model || (wire === 'gemini'
        ? upstream.pathname.match(/\/models\/([^/:]+):/)?.[1] || '' : '')).slice(0, 200);
      const entry = {
        ts: new Date(started).toISOString(), app: req.headers['x-mixrouter-client'] === 'iexa' ? 'iexa' : 'passthrough',
        source: 'gateway', provider: upstream.hostname, provider_id: '', provider_app: '',
        model_in: model, model_out: model, session: '', session_kind: 'anon',
        rule: 'passthrough', slot: '', key_id: '', key_source: 'client', pool: 1,
        strategy: 'passthrough', sticky: false, attempts: 0, failover: false, request_id: randomUUID(),
        in: 0, out: 0, cache_read: 0, bytes_in: size, ms: 0, ttfb_ms: 0, status: 0,
        stream: !!body.stream || /:streamGenerateContent$/.test(upstream.pathname), kind: wire || 'passthrough',
        wire, err: '', err_class: '',
        effort: String(body.reasoning?.effort || body.reasoning_effort || body.output_config?.effort || '').slice(0, 32),
        service_tier: String(body.service_tier || '').slice(0, 32),
      };
      const controller = new AbortController();
      let outgoing, incoming, finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        controller.abort();
        if (!res.writableFinished) {
          outgoing?.destroy();
          incoming?.destroy();
          if (!entry.err) {
            entry.status = 499;
            entry.err = 'Client disconnected';
            entry.err_class = 'client_closed';
          }
        }
        entry.ms = Date.now() - started;
        activeRequests?.finish();
        appendLog?.(entry);
      };
      const deadline = setTimeout(() => {
        entry.status = 504; entry.err = 'Passthrough request timed out'; entry.err_class = 'timeout';
        controller.abort();
        outgoing?.destroy();
        incoming?.destroy();
        fail(504, entry.err);
      }, TOTAL_DEADLINE_MS);
      deadline.unref();
      activeRequests?.start();
      res.once('finish', finish);
      res.once('close', finish);

      const forward = async () => {
        let outbound = raw;
        let historyFold;
        const slimmed = slimImages?.(body, wire);
        if (slimmed?.images_removed) {
          outbound = JSON.stringify(body);
          entry.images_removed = slimmed.images_removed;
          entry.image_bytes_saved = slimmed.bytes_saved;
        }
        const job = imageCompressionJob?.(upstream, wire, body);
        if (job) {
          const compression = new AbortController();
          const cancel = () => compression.abort();
          controller.signal.addEventListener('abort', cancel, { once: true });
          let timer;
          try {
            const result = await Promise.race([
              job(compression.signal),
              new Promise(resolve => {
                timer = setTimeout(() => { cancel(); resolve(null); }, 6000);
                timer.unref();
              }),
            ]);
            if (result?.count) {
              body = result.body;
              outbound = JSON.stringify(body);
              entry.images_recompressed = result.count;
              entry.recompressed_bytes_saved = result.bytesSaved;
            }
          } catch {
            // Compression is optional; keep the original request if the encoder fails.
          } finally {
            clearTimeout(timer);
            controller.signal.removeEventListener('abort', cancel);
          }
        }
        if (controller.signal.aborted || res.destroyed) return;
        if (['responses', 'chat', 'anthropic'].includes(wire)) {
          // Only the destination URL identifies the provider on this client-owned entry point.
          const provider = { base_url: upstream.origin, wire_api: wire };
          if (limitedProvider(provider)) {
            const folded = prepareRoundHistory({
              app: wire === 'anthropic' ? 'claude' : 'codex',
              kind: wire === 'chat' ? 'chat/completions' : wire === 'anthropic' ? 'messages' : 'responses',
              body, resolved: {},
            }, provider);
            if (folded?.body) {
              body = folded.body;
              outbound = JSON.stringify(body);
              historyFold = folded.historyFold;
              if (historyFold) {
                entry.history_archived_items = historyFold.archivedItems;
                entry.history_retained_native_items = historyFold.retainedNativeItems;
                entry.history_original_rounds = historyFold.originalRounds;
                entry.history_outbound_rounds = historyFold.outboundRounds;
              }
            }
          }
        }
        const headers = endToEndHeaders(req.headers);
        delete headers.host;
        delete headers.expect;
        headers['content-length'] = Buffer.byteLength(outbound);
        entry.attempts = 1;
        outgoing = (upstream.protocol === 'https:' ? https : http).request(upstream, {
          method: 'POST', headers, agent: transportAgent?.(upstream.protocol),
        }, response => {
          incoming = response;
          entry.status = response.statusCode;
          entry.ttfb_ms = Date.now() - started;
          const responseHeaders = endToEndHeaders(response.headers);
          responseHeaders['x-mixrouter-images-removed'] = String(entry.images_removed || 0);
          responseHeaders['x-mixrouter-images-recompressed'] = String(entry.images_recompressed || 0);
          responseHeaders['x-mixrouter-image-bytes-saved'] = String(entry.recompressed_bytes_saved || 0);
          if (historyFold)
            responseHeaders['x-mixrouter-history-fold'] = String(historyFold.archivedItems);
          res.writeHead(response.statusCode, responseHeaders);
          res.flushHeaders();
          response.on('error', () => {
            entry.err = 'Upstream response interrupted'; entry.err_class = 'upstream_stream';
            res.destroy();
          });
          response.pipe(res);
        });
        outgoing.on('error', error => {
          if (finished || controller.signal.aborted) return;
          entry.status = 502; entry.err = 'Upstream connection failed'; entry.err_class = error.code || 'network_error';
          fail(502, entry.err);
        });
        outgoing.end(outbound);
      };
      forward().catch(() => {
        if (finished || controller.signal.aborted) return;
        entry.status = 502; entry.err = 'Passthrough request failed'; entry.err_class = 'network_error';
        fail(502, entry.err);
      });
    });
  };
}

module.exports = { createPassthroughHandler };
