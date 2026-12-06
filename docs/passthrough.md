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
Context compaction does not run here. Unchanged bodies retain their original
serialization.

Requests must come through the loopback interface and pass the existing
Host, cross-site and JSON checks. Recursive destinations on the proxy's own
loopback port are rejected. Cancellation and the configured total request
deadline close the upstream request.

The request log records `rule: passthrough` and the compression counters.
Response headers `x-mixrouter-images-removed`, `x-mixrouter-images-recompressed` and
`x-mixrouter-image-bytes-saved` report the image count and serialized bytes
saved by re-encoding. History savings are recorded as `image_bytes_saved`.
Credentials, request bodies and destination query parameters are not
recorded in this log.
