/** 浏览器 Fetch 客户端。缓存、重试和界面提示交给调用层。 */
export type ErrorType = 'CONFIG' | 'NETWORK' | 'TIMEOUT' | 'ABORT' | 'HTTP' | 'BUSINESS' | 'PARSE' | 'UNKNOWN'
export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type ResponseType = 'json' | 'text' | 'blob' | 'arrayBuffer' | 'void'
type Param = string | number | boolean
export type QueryParams = Record<string, Param | readonly Param[] | null | undefined>

export interface RequestMeta {
  silent?: boolean
}

export interface TransferProgress {
  /** 已传输的字节数。总大小未知时，total 和 percent 均为 undefined。 */
  loaded: number
  total?: number | undefined
  percent?: number | undefined
  lengthComputable: boolean
  /** 自上次回调后新增的字节数。 */
  bytes: number
  /** 平滑后的字节/秒和预计剩余秒数。 */
  rate?: number | undefined
  estimated?: number | undefined
}

type ProgressHandler = (progress: TransferProgress) => void

export interface RequestOptions extends Omit<RequestInit, 'method' | 'body'> {
  baseURL?: string
  params?: QueryParams
  /** 毫秒，0 表示不设置超时。 */
  timeout?: number
  /** 传输空闲上限，毫秒，默认关闭。 */
  idleTimeout?: number
  /** 进度通知最小间隔，默认 250 毫秒，0 关闭节流。 */
  progressInterval?: number
  responseType?: ResponseType
  /** 有请求体时启用浏览器 XMLHttpRequest。 */
  onUploadProgress?: ProgressHandler
  onDownloadProgress?: ProgressHandler
  meta?: RequestMeta
}

type RequestInput = RequestOptions & { method?: HttpMethod; body?: unknown }

export interface DownloadOptions extends Omit<RequestOptions, 'responseType'> {
  /** 响应头没有可用文件名时使用。 */
  filename?: string
  /** 返回 false 或抛错可拒绝下载。指定后替代内置 HTML 和 JSON 检测。 */
  validateDownload?: (blob: Blob, response: Response) => boolean | Promise<boolean>
}

export interface HttpResponse<T> {
  data: T
  status: number
  statusText: string
  headers: Headers
  url: string
  /** 从请求开始到响应拦截器完成的毫秒数。 */
  duration: number
}

export interface RequestContext {
  readonly method: HttpMethod
  readonly url: string
  readonly headers: Headers
  readonly options: RequestOptions
  readonly signal?: AbortSignal | undefined
}

export interface ResponseContext extends RequestContext {
  /** 截至进入响应拦截器时的耗时，毫秒。 */
  readonly duration: number
  readonly response: Response
  readonly data: unknown
}

export interface ClientOptions extends Omit<RequestOptions, 'signal'> {
  /** 允许额外接收认证头的 HTTP(S) 来源，按协议、主机和端口精确匹配。 */
  trustedOrigins?: readonly string[]
  getBaseURL?: () => string
  fetcher?: typeof fetch
  onRequest?: (context: RequestContext) => void | Promise<void>
  onResponse?: (context: ResponseContext) => unknown
  onError?: (error: HttpError, context?: RequestContext) => void | Promise<void>
}

interface ErrorDetails {
  status?: number
  code?: number | string | undefined
  data?: unknown
  cause?: unknown
}

export class HttpError extends Error {
  duration?: number
  readonly type: ErrorType
  readonly status?: number | undefined
  readonly code?: number | string | undefined
  readonly data?: unknown
  readonly cause?: unknown

  constructor(type: ErrorType, message: string, details: ErrorDetails = {}) {
    super(message)
    this.name = 'HttpError'
    this.type = type
    this.status = details.status
    this.code = details.code
    this.data = details.data
    this.cause = details.cause
  }
}

export function buildURL(base: string, path: string, params?: QueryParams): string {
  const absolute = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path)
  const url = !base || absolute ? path : base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '')
  const parts: string[] = []
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value == null) continue
    for (const item of Array.isArray(value) ? value : [value]) {
      parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(item)))
    }
  }
  if (!parts.length) return url
  const hash = url.indexOf('#')
  const main = hash < 0 ? url : url.slice(0, hash)
  const suffix = hash < 0 ? '' : url.slice(hash)
  const sep = /[?&]$/.test(main) ? '' : main.includes('?') ? '&' : '?'
  return main + sep + parts.join('&') + suffix
}

const credentialHeaders = ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'x-auth-token']

function httpOrigin(value: string, base?: string) {
  try {
    const url = new URL(value, base)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
  } catch {
    // 无法解析的地址不能作为可信来源。
  }
  return undefined
}

function filterCredentials(headers: Headers, url: string, clientBase: string, trusted: Set<string>) {
  const page = globalThis.location?.href
  const target = httpOrigin(url, globalThis.document?.baseURI ?? page)
  const origin = httpOrigin(clientBase, page)
  if (target && (target === origin || trusted.has(target))) return
  // 无页面上下文的自定义 fetcher 仍可使用相对路径，排除协议相对地址和反斜杠。
  const relative = (value: string) => !/^[a-z][a-z\d+.-]*:|^[/\\]{2}/i.test(value.trim().replace(/[\t\r\n]/g, ''))
  if (!page && !target && relative(clientBase) && relative(url)) return
  for (const name of credentialHeaders) headers.delete(name)
}

function encodeBody(value: unknown, headers: Headers): XMLHttpRequestBodyInit | undefined {
  if (value === undefined) return undefined
  if (typeof FormData !== 'undefined' && value instanceof FormData) {
    // 由浏览器生成 multipart boundary。
    headers.delete('Content-Type')
    return value
  }
  if (typeof URLSearchParams !== 'undefined' && value instanceof URLSearchParams) {
    headers.set('Content-Type', 'application/x-www-form-urlencoded;charset=UTF-8')
    return value
  }
  if (
    typeof value === 'string' ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof Blob !== 'undefined' && value instanceof Blob)
  )
    return value as XMLHttpRequestBodyInit
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json;charset=UTF-8')
  const json = JSON.stringify(value)
  if (json === undefined) throw new HttpError('CONFIG', 'Cannot serialize the request body')
  return json
}

const now = () => globalThis.performance?.now() ?? Date.now()

function progressTracker(handler: ProgressHandler | undefined, interval: number) {
  let previous = 0
  let loaded = 0
  let total: number | undefined
  let last = now()
  let rate: number | undefined
  function flush() {
    if (!handler || loaded <= previous) return
    const time = now()
    const elapsed = time - last
    const bytes = loaded - previous
    if (elapsed >= 1) {
      const sample = (bytes * 1000) / elapsed
      rate = rate === undefined ? sample : rate * 0.7 + sample * 0.3
    }
    last = time
    previous = loaded
    const event: TransferProgress = {
      loaded,
      total,
      bytes,
      rate,
      lengthComputable: total !== undefined,
      percent: total === undefined ? undefined : (loaded / total) * 100,
      estimated: total === undefined ? undefined : total === loaded ? 0 : rate ? (total - loaded) / rate : undefined
    }
    // 同步通知允许在回调中取消当前传输。展示层异常不影响请求。
    try {
      void Promise.resolve(handler(event)).catch(() => {})
    } catch {
      // 同步异常与 Promise 拒绝同样隔离。
    }
  }
  return {
    update(value: number, size: number) {
      if (!handler || value <= loaded) return
      loaded = value
      total = Number.isSafeInteger(size) && size > 0 && loaded <= size ? size : undefined
      if (!previous || loaded === total || now() - last >= interval) flush()
    },
    flush
  }
}

type Task = ReturnType<typeof cancellation>

function trackDownload(response: Response, handler: ProgressHandler | undefined, interval: number, task: Task) {
  if (!response.body || (!handler && !task.idleTimeout)) return response
  const progress = progressTracker(handler, interval)
  // Fetch 返回解压后的字节，压缩过的 Content-Length 不能作为分母。
  const encoding = response.headers.get('Content-Encoding')
  const size = encoding && encoding !== 'identity' ? 0 : Number(response.headers.get('Content-Length'))
  let loaded = 0
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      task.check()
      if (chunk.byteLength) {
        task.activity()
        loaded += chunk.byteLength
        progress.update(loaded, size)
      }
      controller.enqueue(chunk)
    },
    flush() {
      task.pauseIdle()
      progress.flush()
    }
  })
  const body = response.body.pipeThrough(counter, task.signal ? { signal: task.signal } : {})
  return new Response(body, { headers: response.headers, status: response.status })
}

async function sendXHR(ctx: RequestContext, body: XMLHttpRequestBodyInit, init: RequestInit, task: Task) {
  const { method, url, headers, signal, options } = ctx
  const { credentials, redirect, mode, ...rest } = init
  // XHR 自动跟随重定向，无法执行其他重定向策略。
  if (redirect && redirect !== 'follow') throw new HttpError('CONFIG', 'XMLHttpRequest only supports redirect mode "follow"')
  if (credentials === 'omit' || (mode && mode !== 'cors') || Object.values(rest).some(v => v !== undefined)) {
    throw new HttpError('CONFIG', 'XMLHttpRequest does not support the specified Fetch options')
  }
  if (typeof XMLHttpRequest === 'undefined') {
    throw new HttpError('CONFIG', 'Upload progress and upload idle timeouts require XMLHttpRequest')
  }
  const xhr = new XMLHttpRequest()
  const abort = () => xhr.abort()
  try {
    const response = await new Promise<Response>((resolve, reject) => {
      const interval = options.progressInterval ?? 250
      const up = progressTracker(options.onUploadProgress, interval)
      let down: ReturnType<typeof progressTracker> | undefined
      const startDownload = () => {
        if (!down && options.responseType !== 'void') down = progressTracker(options.onDownloadProgress, interval)
      }
      xhr.upload.onprogress = event => {
        if (signal?.aborted) return
        task.activity()
        up.update(event.loaded, event.lengthComputable ? event.total : 0)
      }
      xhr.upload.onload = () => {
        // 请求体已发完，服务器处理时间只受总超时限制。
        task.pauseIdle()
        up.flush()
      }
      xhr.onreadystatechange = () => {
        if (xhr.readyState === 2) {
          task.activity()
          startDownload()
        }
      }
      xhr.onprogress = event => {
        if (signal?.aborted) return
        task.activity()
        if (xhr.status >= 200 && xhr.status < 300) {
          startDownload()
          down?.update(event.loaded, event.lengthComputable ? event.total : 0)
        }
      }
      xhr.onerror = () => reject(new HttpError('NETWORK', 'Network request failed'))
      xhr.onabort = () => reject(new HttpError('ABORT', 'Request aborted'))
      xhr.onload = () => {
        try {
          task.pauseIdle()
          up.flush()
          down?.flush()
          const responseHeaders = new Headers()
          for (const line of xhr.getAllResponseHeaders().split(/\r?\n/)) {
            const i = line.indexOf(':')
            if (i > 0) responseHeaders.append(line.slice(0, i), line.slice(i + 1).trim())
          }
          const { status, statusText } = xhr
          const data = status === 204 || status === 205 || status === 304 ? null : xhr.response
          resolve(new Response(data, { status, statusText, headers: responseHeaders }))
        } catch (error) {
          reject(error)
        }
      }
      xhr.open(method, url)
      xhr.responseType = 'blob'
      xhr.withCredentials = credentials === 'include'
      headers.forEach((value, key) => xhr.setRequestHeader(key, value))
      signal?.addEventListener('abort', abort)
      xhr.send(body)
    })
    return { response, url: xhr.responseURL || url }
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

async function decode(response: Response, type: ResponseType, method: HttpMethod): Promise<unknown> {
  const empty = method === 'HEAD' || response.status === 204 || response.status === 205
  if (!response.ok) {
    const text = empty ? '' : await response.text()
    let data: unknown = text
    try {
      data = JSON.parse(text)
    } catch {
      /* 错误页可能是纯文本。 */
    }
    throw new HttpError('HTTP', 'HTTP ' + response.status + ' ' + response.statusText, { status: response.status, data })
  }
  if (empty) return undefined
  if (type === 'void') {
    await response.body?.cancel()
    return undefined
  }
  if (type === 'blob') return response.blob()
  if (type === 'arrayBuffer') return response.arrayBuffer()
  const text = await response.text()
  if (type === 'text') return text
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (cause) {
    throw new HttpError('PARSE', 'The response is not valid JSON', { status: response.status, cause })
  }
}

/** 对外取消与超时共用一个生命周期，覆盖异步拦截器、网络和读取响应体。 */
function cancellation(signal: AbortSignal | null | undefined, timeout: number, idleTimeout: number) {
  const controller = typeof AbortController === 'undefined' ? undefined : new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  function pauseIdle() {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = undefined
  }
  function activity() {
    if (!idleTimeout || reason) return
    pauseIdle()
    idleTimer = setTimeout(() => stop(new HttpError('TIMEOUT', 'Transfer timed out due to inactivity', { code: 'IDLE_TIMEOUT' })), idleTimeout)
  }
  let reason: HttpError | undefined
  let reject!: (error: HttpError) => void
  const stopped = new Promise<never>((_, fail) => {
    reject = fail
  })
  function stop(error: HttpError) {
    if (reason) return
    reason = error
    reject(error)
    controller?.abort()
  }
  const abort = () => stop(new HttpError('ABORT', 'Request aborted'))
  signal?.addEventListener('abort', abort)
  if (timeout > 0) timer = setTimeout(() => stop(new HttpError('TIMEOUT', 'Request timed out')), timeout)
  return {
    signal: controller?.signal ?? signal ?? undefined,
    stopped,
    idleTimeout,
    activity,
    pauseIdle,
    check() {
      if (reason) throw reason
    },
    dispose() {
      pauseIdle()
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }
}

function safeName(value: string) {
  const name = value
    .split(/[\\/]/)
    .pop()!
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
  return name === '.' || name === '..' ? '' : name
}

function downloadName(headers: Headers, fallback: string | undefined, url: string) {
  const header = headers.get('Content-Disposition') ?? ''
  let plain = ''
  const params = /;\s*([^=;\s]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]*))/g
  let match: RegExpExecArray | null
  while ((match = params.exec(header))) {
    const key = match[1]?.toLowerCase()
    const value = match[2] === undefined ? (match[3] ?? '').trim() : match[2].replace(/\\(["\\])/g, '$1')
    if (key === 'filename') plain = safeName(value)
    if (key === 'filename*') {
      const encoded = /^utf-8'[^']*'(.*)$/i.exec(value)
      if (encoded?.[1]) {
        try {
          const name = safeName(decodeURIComponent(encoded[1]))
          if (name) return name
        } catch {
          // 编码不合法时继续使用普通文件名。
        }
      }
    }
  }
  const part = url.split(/[?#]/)[0]?.split('/').pop() ?? ''
  let pathName = part
  try {
    pathName = decodeURIComponent(part)
  } catch {
    // 保留 URL 中的原始文件名。
  }
  return plain || safeName(fallback ?? '') || safeName(pathName) || 'download'
}

async function checkDownload(blob: Blob, response: Response, validate?: DownloadOptions['validateDownload']) {
  const status = response.status
  if (validate) {
    if (!(await validate(blob, response))) throw new HttpError('BUSINESS', 'Download validation failed', { status })
    return
  }
  const type = blob.type.split(';')[0]?.trim().toLowerCase() ?? ''
  const problem = type === 'application/problem+json'
  const json = /[/+]json$/.test(type)
  // 错误页或错误 JSON 可能被网关标为二进制。仅读取短前缀，避免扫描整个大文件。
  const prefix = json ? '' : (await blob.slice(0, 512).text()).trimStart()
  if (type === 'text/html' || type === 'application/xhtml+xml' || /^<(?:!doctype\s+html|html|head|body)\b/i.test(prefix)) {
    throw new HttpError('BUSINESS', 'Received an HTML page instead of the requested file', { status })
  }
  if (!json && !prefix.startsWith('{')) return
  if (blob.size > 1024 * 1024) {
    if (problem) throw new HttpError('BUSINESS', 'Download failed', { status })
    return
  }
  const text = await blob.text()
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (cause) {
    if (!json) return
    throw new HttpError('PARSE', 'The downloaded file is not valid JSON', { status, cause })
  }
  const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  const code = typeof obj.code === 'string' || typeof obj.code === 'number' ? obj.code : undefined
  const message = obj.message ?? obj.msg ?? obj.detail ?? obj.title ?? obj.error
  const errorStatus = /^[45]\d{2}$/.test(String(code ?? obj.status))
  if (problem || obj.success === false || (errorStatus && typeof message === 'string')) {
    throw new HttpError('BUSINESS', typeof message === 'string' ? message : 'Download failed', { status, code, data })
  }
}

export function createHttpClient(defaults: ClientOptions = {}) {
  const { getBaseURL, fetcher, onRequest, onResponse, onError, trustedOrigins = [], ...base } = defaults
  const trusted = new Set<string>()
  for (const value of trustedOrigins) {
    const origin = httpOrigin(value)
    if (!origin || new URL(value).href !== origin + '/') {
      throw new HttpError('CONFIG', 'Each trustedOrigins entry must be an HTTP or HTTPS origin without a path, query, fragment, or credentials')
    }
    trusted.add(origin)
  }

  async function dispatch<T>(path: string, input: RequestInput, download?: DownloadOptions): Promise<HttpResponse<T>> {
    const start = now()
    let context: RequestContext | undefined
    let cancel: ReturnType<typeof cancellation> | undefined
    let phase: ErrorType = 'CONFIG'
    try {
      const { method = 'GET', body, ...overrides } = input
      const opts = {
        ...base,
        ...overrides,
        meta: { ...base.meta, ...overrides.meta },
        params: { ...base.params, ...overrides.params }
      }
      const {
        baseURL,
        params,
        meta,
        timeout = 10000,
        signal,
        headers: rawHeaders,
        responseType = 'json',
        idleTimeout = 0,
        progressInterval = 250,
        onUploadProgress,
        onDownloadProgress,
        ...init
      } = opts
      if (signal?.aborted) throw new HttpError('ABORT', 'Request aborted')
      for (const [key, value] of Object.entries({ timeout, idleTimeout, progressInterval })) {
        if (!Number.isFinite(value) || value < 0 || value > 2147483647) {
          throw new HttpError('CONFIG', key + ' must be between 0 and 2147483647 milliseconds')
        }
      }
      if ((method === 'GET' || method === 'HEAD') && body !== undefined) {
        throw new HttpError('CONFIG', method + ' requests cannot have a body')
      }
      // 请求可以覆盖发送地址，但不能将新地址自动加入认证头的可信来源。
      const clientBase = overrides.baseURL == null ? getBaseURL?.() ?? baseURL ?? '' : undefined
      const url = buildURL(clientBase ?? overrides.baseURL ?? '', path, params)
      const headers = new Headers(base.headers)
      if (typeof Blob !== 'undefined' && body instanceof Blob && body.type) headers.set('Content-Type', body.type)
      if (overrides.headers) new Headers(rawHeaders).forEach((value, key) => headers.set(key, value))
      const payload = encodeBody(body, headers)
      if (signal?.aborted) throw new HttpError('ABORT', 'Request aborted')
      const task = cancellation(signal, timeout, idleTimeout)
      cancel = task
      const ctx: RequestContext = {
        method,
        url,
        headers,
        signal: task.signal,
        options: { ...opts, headers, responseType, timeout, idleTimeout, progressInterval, meta, signal: task.signal ?? null }
      }
      context = ctx
      async function execute() {
        await onRequest?.(ctx)
        task.check()
        if (credentialHeaders.some(name => headers.has(name))) {
          filterCredentials(headers, url, clientBase ?? getBaseURL?.() ?? base.baseURL ?? '', trusted)
        }
        phase = 'NETWORK'
        const useXHR = payload !== undefined && (!!onUploadProgress || idleTimeout > 0)
        if (useXHR && fetcher) {
          throw new HttpError('CONFIG', 'A custom fetcher cannot be used with upload progress or an upload idle timeout')
        }
        task.activity()
        let result: { response: Response; url?: string }
        if (useXHR) {
          result = await sendXHR(ctx, payload, init, task)
        } else {
          const requestInit: RequestInit = { ...init, method, headers }
          if (payload !== undefined) requestInit.body = payload
          if (task.signal) requestInit.signal = task.signal
          result = { response: await (fetcher ?? fetch)(url, requestInit) }
        }
        task.check()
        const { response } = result
        let source = response
        if (!useXHR && method !== 'HEAD' && (responseType !== 'void' || !response.ok)) {
          task.activity()
          source = trackDownload(response, response.ok ? onDownloadProgress : undefined, progressInterval, task)
        }
        const data = await decode(source, responseType, method)
        task.pauseIdle()
        task.check()
        phase = 'UNKNOWN'
        if (download) {
          if (!(data instanceof Blob)) {
            throw new HttpError('PARSE', 'The download response did not contain a file', { status: response.status })
          }
          await checkDownload(data, response, download.validateDownload)
          task.check()
        }
        const value = onResponse ? await onResponse({ ...ctx, response, data, duration: now() - start }) : data
        if (download && !(value instanceof Blob)) {
          throw new HttpError('CONFIG', 'The download response interceptor must return a Blob')
        }
        return {
          data: value as T,
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
          url: response.url || result.url || url,
          duration: now() - start
        }
      }
      return await Promise.race([execute(), task.stopped])
    } catch (cause) {
      const error =
        cause instanceof HttpError
          ? cause
          : cause instanceof Error && cause.name === 'AbortError'
            ? new HttpError('ABORT', 'Request aborted', { cause })
            : new HttpError(phase, cause instanceof Error ? cause.message : 'Request failed', { cause })
      error.duration = now() - start
      if (onError && error.type !== 'ABORT' && !(input.meta?.silent ?? base.meta?.silent)) {
        // 日志失败或耗时不能改变请求结果。
        const captured = context
        void Promise.resolve()
          .then(() => onError(error, captured))
          .catch(() => {})
      }
      throw error
    } finally {
      cancel?.dispose()
    }
  }

  function methods<Raw extends boolean>(raw: Raw) {
    async function request<T = unknown>(path: string, input: RequestInput = {}) {
      const result = await dispatch<T>(path, input)
      return (raw ? result : result.data) as Raw extends true ? HttpResponse<T> : T
    }
    return {
      request,
      get: <T = unknown>(path: string, options?: RequestOptions) => request<T>(path, { ...options, method: 'GET' }),
      head: (path: string, options?: RequestOptions) => request<void>(path, { ...options, method: 'HEAD' }),
      post: <T = unknown>(path: string, body?: unknown, options?: RequestOptions) => request<T>(path, { ...options, method: 'POST', body }),
      put: <T = unknown>(path: string, body?: unknown, options?: RequestOptions) => request<T>(path, { ...options, method: 'PUT', body }),
      patch: <T = unknown>(path: string, body?: unknown, options?: RequestOptions) =>
        request<T>(path, { ...options, method: 'PATCH', body }),
      delete: <T = unknown>(path: string, options?: RequestOptions & { body?: unknown }) =>
        request<T>(path, { ...options, method: 'DELETE' }),
      upload: <T = unknown>(path: string, body: FormData | Blob, options?: RequestOptions) =>
        request<T>(path, { ...options, method: 'POST', body })
    }
  }

  async function download(path: string, options: DownloadOptions = {}) {
    const { filename, validateDownload: _validateDownload, ...config } = options
    const result = await dispatch<Blob>(path, { ...config, method: 'GET', responseType: 'blob' }, options)
    return { blob: result.data, filename: downloadName(result.headers, filename, result.url) }
  }

  return { ...methods(false), raw: methods(true), download }
}

export type HttpClient = ReturnType<typeof createHttpClient>
