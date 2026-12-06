# Client-controlled passthrough

`POST /v1/passthrough` accepts a JSON model request with these local headers:

- `x-mixrouter-upstream`: the original absolute HTTP(S) endpoint, including
  its path and query.
- `x-mixrouter-client: iexa`: identifies iExA in the request log.

The caller supplies its own authorization and protocol headers. MixRouter
preserves these, the destination, model, reasoning, service tier and other
request fields. Hop-by-hop headers and the local `x-mixrouter-*` headers are
removed before forwarding. The response status, end-to-end headers and body
stream are relayed without protocol conversion or an additional retry.

When image compression is enabled, eligible inline images in Responses,
Chat Completions, Anthropic Messages and Gemini requests use the existing
same-resolution compressor. Only smaller encodings replace the outbound
image. Historical-image removal runs first using the existing retention
settings and supported protocols. With `keep_last_turns: 1`, images from the
current and previous user turns remain; older eligible images become text
placeholders. Client conversation files and attachments remain unchanged.

After historical-image retention and image re-encoding, the relay calls the
shared `prepareRoundHistory(plan, provider)` for Responses (`/responses`),
Chat Completions (`/chat/completions`) and Anthropic Messages (`/messages`)
endpoints on `chatflowsai.com` or `omniai.cc`, including their subdomains.
Eligibility comes only from the actual upstream URL, never a client-supplied
provider name. `/responses/compact`, token-counting endpoints, Gemini, other
paths and other domains do not enter history folding.

Near the hundred-response boundary, eligible completed steps and tool results
are recorded verbatim in JSON history envelopes, in their original order.
This does not call a summary model. Pending or cross-boundary tool records and
opaque reasoning remain native; an unsafe projection returns no fold. The
image encoder's result is the input to this projection, so folding cannot
restore removed images or overwrite recompressed images. Existing envelopes
are not wrapped again; later batches can archive newly completed steps.
When no safe fold is available, the relay forwards the result of the existing
image pipeline. When neither pipeline changes the body, its original raw
serialization is preserved.

Folding does not change the upstream URL or query, authentication, model,
effort, tier, session headers or other request settings. It does not select a
route, change a session binding, convert protocols or add a retry. No summary
or token-triggered text compaction runs on this entry point; routed token
compaction settings are unchanged.

An iExA installation with its existing `IEXA_MIXROUTER_URL` relay enabled uses
this entry point without an app or Agent change or restart. Direct provider
POSTs pass through the relay; profiles already targeting the relay origin
are not wrapped a second time. The envelope preserves only the history that
iExA actually serializes. Its installed Responses serializer sends text,
images and function-call/result records; raw Responses item IDs, encrypted
reasoning items and other built-in tool items are not reconstructed here.

Requests must come through the loopback interface and pass the existing
Host, cross-site and JSON checks. Recursive destinations on the proxy's own
loopback port are rejected. Cancellation and the configured total request
deadline close the upstream request.

The request log records `rule: passthrough` and the compression counters.
Response headers `x-mixrouter-images-removed`, `x-mixrouter-images-recompressed` and
`x-mixrouter-image-bytes-saved` report the image count and serialized bytes
saved by re-encoding. Historical-image savings are recorded as `image_bytes_saved`.
When a fold occurs, `x-mixrouter-history-fold` reports the number of archived
items. The request-log whitelist also accepts these numeric fold counters:

- `history_archived_items`: items recorded verbatim in the new envelope.
- `history_retained_native_items`: items before the archive boundary that
  remain in their native protocol form.
- `history_original_rounds`: model-response groups plus the current request
  before folding.
- `history_outbound_rounds`: the same count after folding.

These are independent numeric log fields. `strategy` always remains
`passthrough`. Without a fold, these counters and the fold header are absent.
Credentials, request bodies and destination query parameters are not
recorded in this log.
