// Copyright (c) Qualcomm Technologies, Inc. and/or its subsidiaries.
// SPDX-License-Identifier: BSD-3-Clause-Clear

export interface OpenApiProxyOptions {
  /**
   * The API servers the proxy may send requests to, as origins such as
   * `https://api.example.com`. A request to any other scheme, host, or port is
   * rejected. Entries can't contain a path.
   */
  allowedServers: string[]

  /**
   * The largest request or response body the proxy accepts, in bytes.
   *
   * @default 10485760
   */
  maxBodySize?: number

  /**
   * How long the proxy waits for the API server to respond, in milliseconds.
   *
   * @default 30000
   */
  timeout?: number
}

/**
 * The JSON body the browser POSTs to the proxy. It describes the request to
 * send to the API server.
 */
export interface OpenApiProxyRequest {
  body?: string
  headers?: Record<string, string>
  method: string
  url: string
}

/**
 * Set on responses the proxy produced itself, as opposed to responses it
 * relayed from the API server. Their body is `{"error": string}`.
 */
export const OPEN_API_PROXY_ERROR_HEADER = "x-openapi-proxy-error"

/**
 * Carries the `Location` of a relayed redirect. A browser `fetch` follows any
 * 3xx response that has a `Location`, which would send the proxy request
 * itself to the redirect target, so the header is renamed.
 */
export const OPEN_API_PROXY_LOCATION_HEADER = "x-openapi-proxy-location"

const methods = new Set([
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
  "QUERY",
])

const hopByHopHeaders = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]

const droppedRequestHeaders = new Set([
  ...hopByHopHeaders,
  "content-length",
  "host",
])

/**
 * `fetch` decodes the body, so the upstream encoding and length no longer
 * describe it. `set-cookie` would otherwise land on the docs site's origin.
 */
const droppedResponseHeaders = new Set([
  ...hopByHopHeaders,
  "content-encoding",
  "content-length",
  "set-cookie",
  "set-cookie2",
])

class ProxyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

function toOrigin(server: string): string {
  let url: URL
  try {
    url = new URL(server)
  } catch {
    throw new Error(`allowedServers: "${server}" is not a valid URL.`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`allowedServers: "${server}" must use http or https.`)
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username) {
    throw new Error(
      `allowedServers: "${server}" must be an origin without a path, such as "${url.origin}".`,
    )
  }
  return url.origin
}

async function readBody(
  stream: ReadableStream<Uint8Array> | null,
  maxBodySize: number,
  tooLarge: () => ProxyError,
): Promise<Uint8Array | null> {
  if (!stream) {
    return null
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > maxBodySize) {
      await stream.cancel().catch(() => {})
      throw tooLarge()
    }
    chunks.push(chunk)
  }
  if (!size) {
    return null
  }
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

function parseEnvelope(value: unknown): OpenApiProxyRequest {
  if (!value || typeof value !== "object") {
    throw new ProxyError(400, "The request body must be a JSON object.")
  }
  const {body, headers, method, url} = value as Record<string, unknown>
  if (typeof method !== "string" || !methods.has(method.toUpperCase())) {
    throw new ProxyError(400, `Unsupported method: ${String(method)}.`)
  }
  if (typeof url !== "string") {
    throw new ProxyError(400, "`url` must be a string.")
  }
  if (body !== undefined && typeof body !== "string") {
    throw new ProxyError(400, "`body` must be a string.")
  }
  if (
    headers !== undefined &&
    (!headers ||
      typeof headers !== "object" ||
      Object.values(headers).some((header) => typeof header !== "string"))
  ) {
    throw new ProxyError(400, "`headers` must map names to strings.")
  }
  return {
    body,
    headers: headers as Record<string, string> | undefined,
    method: method.toUpperCase(),
    url,
  }
}

function isTimeout(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError"
}

function errorResponse(error: ProxyError): Response {
  return Response.json(
    {error: error.message},
    {
      headers: {[OPEN_API_PROXY_ERROR_HEADER]: "true"},
      status: error.status,
    },
  )
}

/**
 * Creates the request handler behind the OpenAPI "Try it" dialog. The browser
 * POSTs an {@link OpenApiProxyRequest} describing an API call; the handler
 * sends it to the API server and relays the response.
 *
 * Only servers listed in `allowedServers` can be reached. Redirects are
 * returned rather than followed, with their `Location` moved to
 * {@link OPEN_API_PROXY_LOCATION_HEADER}. Cookies the API server sets are
 * dropped.
 *
 * @since next-release
 */
export function createOpenApiProxy({
  allowedServers,
  maxBodySize = 10 * 1024 * 1024,
  timeout = 30_000,
}: OpenApiProxyOptions): (request: Request) => Promise<Response> {
  const origins = new Set(allowedServers.map(toOrigin))

  async function proxy(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      throw new ProxyError(405, "The proxy only accepts POST requests.")
    }
    const raw = await readBody(
      request.body,
      maxBodySize,
      () => new ProxyError(413, "The request body is too large."),
    )
    let envelope: OpenApiProxyRequest
    try {
      envelope = parseEnvelope(
        JSON.parse(new TextDecoder().decode(raw ?? undefined)),
      )
    } catch (error) {
      throw error instanceof ProxyError
        ? error
        : new ProxyError(400, "The request body must be valid JSON.")
    }

    const headers = new Headers()
    for (const [name, value] of Object.entries(envelope.headers ?? {})) {
      if (droppedRequestHeaders.has(name.toLowerCase())) {
        continue
      }
      try {
        headers.set(name, value)
      } catch {
        throw new ProxyError(400, `Invalid header: ${name}.`)
      }
    }

    let target: URL
    try {
      target = new URL(envelope.url)
    } catch {
      throw new ProxyError(400, `Invalid URL: ${envelope.url}.`)
    }
    if (!origins.has(target.origin) || target.username || target.password) {
      throw new ProxyError(
        403,
        `${target.origin} is not in the proxy's allowed servers.`,
      )
    }

    let upstream: Response
    try {
      upstream = await fetch(target, {
        body:
          envelope.method === "GET" || envelope.method === "HEAD"
            ? undefined
            : envelope.body,
        headers,
        method: envelope.method,
        redirect: "manual",
        signal: AbortSignal.timeout(timeout),
      })
    } catch (error) {
      if (isTimeout(error)) {
        throw new ProxyError(504, `${target.origin} did not respond in time.`)
      }
      throw new ProxyError(502, `Could not reach ${target.origin}.`)
    }

    const responseHeaders = new Headers()
    upstream.headers.forEach((value, name) => {
      if (name === "location") {
        responseHeaders.set(OPEN_API_PROXY_LOCATION_HEADER, value)
      } else if (!droppedResponseHeaders.has(name)) {
        responseHeaders.append(name, value)
      }
    })
    let body: Uint8Array | null
    try {
      body = await readBody(
        upstream.body,
        maxBodySize,
        () => new ProxyError(502, "The response body is too large."),
      )
    } catch (error) {
      if (error instanceof ProxyError) {
        throw error
      }
      if (isTimeout(error)) {
        throw new ProxyError(504, `${target.origin} did not respond in time.`)
      }
      throw new ProxyError(502, `${target.origin} closed the connection.`)
    }
    return new Response(body as BodyInit | null, {
      headers: responseHeaders,
      status: upstream.status,
      statusText: upstream.statusText,
    })
  }

  return async (request) => {
    try {
      return await proxy(request)
    } catch (error) {
      if (error instanceof ProxyError) {
        return errorResponse(error)
      }
      throw error
    }
  }
}
