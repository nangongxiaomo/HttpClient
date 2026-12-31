import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHttpClient, HttpError, buildURL } from './dist/HttpClient.js'

const basicProgress = ({ loaded, total, percent }) => ({ loaded, total, percent })
const json = data => new Response(JSON.stringify(data))
const fails = type => error => error instanceof HttpError && error.type === type

test('URL 拼接、数组、特殊字符、查询和 hash', () => {
  assert.equal(
    buildURL('./api/', '/x.json?z=1#title', {
      q: 'A &中',
      tags: [1, 2],
      empty: null,
      ignore: undefined,
      show: false,
      count: 0
    }),
    './api/x.json?z=1&q=A%20%26%E4%B8%AD&tags=1&tags=2&show=false&count=0#title'
  )
  assert.equal(buildURL('https://a.test/api', 'https://b.test/path'), 'https://b.test/path')
})

test('真实 HTTP 请求、文件上传和响应体超时', async t => {
  const server = createServer(async (req, res) => {
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('{"data":')
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    res.end(JSON.stringify({ method: req.method, body, contentType: req.headers['content-type'] }))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const baseURL = 'http://127.0.0.1:' + server.address().port
  const client = createHttpClient({ baseURL, headers: { 'Content-Type': 'application/json' } })
  const result = await client.post('echo', { name: '示例' })
  assert.equal(result.body, '{"name":"示例"}')
  const form = new FormData()
  form.append('file', new Blob(['sample']), 'file.txt')
  const csv = await client.upload('upload', new Blob(['a,b'], { type: 'text/csv' }))
  assert.equal(csv.contentType, 'text/csv')
  const upload = await client.upload('upload', form)
  assert.match(upload.contentType, /multipart\/form-data; boundary=/)
  assert.match(upload.body, /file.txt/)
  assert.match(upload.body, /sample/)
  let received = false
  const slow = createHttpClient({
    baseURL,
    fetcher: async (...args) => {
      const response = await fetch(...args)
      received = true
      return response
    }
  })
  await assert.rejects(slow.get('slow', { timeout: 300 }), fails('TIMEOUT'))
  assert.ok(received)
})

test('Fetch 按块报告下载字节数，保留文件类型和内容', async () => {
  const events = []
  const client = createHttpClient({
    onDownloadProgress: event => events.push(event),
    fetcher: async (_, init) => {
      assert.equal('onDownloadProgress' in init, false)
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(1))
          controller.enqueue(Uint8Array.of(2, 3, 4))
          controller.close()
        }
      })
      return new Response(body, { headers: { 'Content-Length': '4', 'Content-Type': 'application/octet-stream' } })
    }
  })
  const file = await client.get('/file', { responseType: 'blob' })
  assert.equal(file.type, 'application/octet-stream')
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2, 3, 4])
  assert.deepEqual(events.map(p => p.bytes), [1, 3])
  assert.equal(events[1].estimated, 0)
  assert.equal(events[1].lengthComputable, true)
  assert.deepEqual(events.map(basicProgress), [
    { loaded: 1, total: 4, percent: 25 },
    { loaded: 4, total: 4, percent: 100 }
  ])
})

test('长度未知或响应压缩时只报告字节数，跳过无正文请求', async () => {
  for (const headers of [{}, { 'Content-Encoding': 'gzip', 'Content-Length': '50' }]) {
    const events = []
    const client = createHttpClient({
      fetcher: async () => new Response('"好"', { headers }),
      onDownloadProgress: event => events.push(event)
    })
    assert.equal(await client.get('/json'), '好')
    await client.head('/file')
    await client.get('/file', { responseType: 'void' })
    assert.equal(events[0].lengthComputable, false)
    assert.equal(events[0].estimated, undefined)
    assert.deepEqual(events.map(basicProgress), [{ loaded: 5, total: undefined, percent: undefined }])
  }
})

test('下载进度回调中取消时停止读取流', async () => {
  const controller = new AbortController()
  let cancelled = false
  const client = createHttpClient({
    fetcher: async () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(Uint8Array.of(1)) },
      cancel() { cancelled = true }
    }))
  })
  await assert.rejects(client.get('/file', {
    signal: controller.signal,
    onDownloadProgress: () => controller.abort()
  }), fails('ABORT'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancelled, true)
})

function mockXHR(t, send) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'XMLHttpRequest', original)
    else delete globalThis.XMLHttpRequest
  })
  globalThis.XMLHttpRequest = class {
    upload = {}
    headers = new Headers()
    status = 200
    open(method, url) { Object.assign(this, { method, url }) }
    setRequestHeader(key, value) { this.headers.set(key, value) }
    getAllResponseHeaders() { return 'Content-Type: application/json\r\nX-Test: yes\r\n' }
    send(body) { send(this, body) }
    abort() { this.aborted = true; this.onabort() }
  }
}

test('FormData 上传和响应进度分别报告，保留请求和响应拦截器', async t => {
  const form = new FormData()
  form.append('file', new Blob(['abc']), 'test.txt')
  const up = [], down = []
  mockXHR(t, (xhr, body) => {
    assert.equal(body, form)
    assert.equal(xhr.method, 'POST')
    assert.equal(xhr.url, '/api/upload')
    assert.equal(xhr.headers.has('content-type'), false)
    assert.equal(xhr.headers.get('x-client'), 'test')
    assert.equal(xhr.withCredentials, true)
    xhr.upload.onprogress({ loaded: 50, total: 200, lengthComputable: true })
    xhr.upload.onprogress({ loaded: 200, total: 200, lengthComputable: true })
    xhr.onprogress({ loaded: 2, lengthComputable: false })
    xhr.response = new Blob(['{}'])
    xhr.onload()
  })
  const client = createHttpClient({
    baseURL: '/api',
    headers: { 'Content-Type': 'application/json' },
    onRequest: ({ headers }) => headers.set('x-client', 'test'),
    onResponse: ({ response, data }) => [response.headers.get('x-test'), data]
  })
  const result = await client.post('/upload', form, {
    credentials: 'include',
    onUploadProgress: event => up.push(event),
    onDownloadProgress: event => down.push(event)
  })
  assert.deepEqual(result, ['yes', {}])
  assert.deepEqual(up.map(basicProgress), [{ loaded: 50, total: 200, percent: 25 }, { loaded: 200, total: 200, percent: 100 }])
  assert.deepEqual(down.map(basicProgress), [{ loaded: 2, total: undefined, percent: undefined }])
})

test('上传进度保留 HTTP 错误、取消和超时，拒绝不兼容的传输配置', async t => {
  let active
  mockXHR(t, xhr => {
    active = xhr
    if (xhr.url === '/error') {
      xhr.status = 413
      xhr.response = new Blob(['{"limit":5}'])
      xhr.onload()
    }
  })
  const client = createHttpClient({ onUploadProgress() {} })
  await assert.rejects(client.put('/file', 'abc', { redirect: 'error' }), fails('CONFIG'))
  await assert.rejects(client.put('/file', 'abc', { credentials: 'omit' }), fails('CONFIG'))
  assert.equal(active, undefined)
  await assert.rejects(client.put('/error', 'abc'), { type: 'HTTP', status: 413, data: { limit: 5 } })
  const controller = new AbortController()
  const pending = client.put('/file', 'abc', { signal: controller.signal })
  await Promise.resolve()
  controller.abort()
  await assert.rejects(pending, fails('ABORT'))
  assert.equal(active.aborted, true)
  await assert.rejects(client.put('/file', 'abc', { timeout: 20 }), fails('TIMEOUT'))
  assert.equal(active.aborted, true)
})

test('raw 保留响应元数据、异步拦截结果和耗时，失败时记录耗时', async () => {
  let duration
  const client = createHttpClient({
    baseURL: '/api',
    fetcher: async (url, init) => {
      assert.equal('idleTimeout' in init || 'progressInterval' in init, false)
      if (url.endsWith('/fail')) return new Response('bad', { status: 500 })
      return new Response('{"value":42}', { status: 201, statusText: 'Created', headers: { 'X-Id': 'ok' } })
    },
    async onResponse(ctx) {
      duration = ctx.duration
      return ctx.data.value
    }
  })
  const result = await client.raw.post('/items', {}, { params: { page: 1 }, progressInterval: 0, idleTimeout: 0 })
  assert.equal(result.url, '/api/items?page=1')
  assert.equal(result.status, 201)
  assert.equal(result.statusText, 'Created')
  assert.equal(result.headers.get('X-Id'), 'ok')
  assert.equal(result.data, 42)
  assert.ok(duration >= 0 && result.duration >= duration)
  assert.equal(await client.get('/items'), 42)
  await assert.rejects(client.raw.get('/fail'), e => e.type === 'HTTP' && e.duration >= 0)
})

test('下载解析 UTF-8、引号和路径，按响应头、备用名、URL 依次回退', async () => {
  const client = createHttpClient({
    fetcher: async (_, init) => {
      assert.equal('filename' in init || 'validateDownload' in init, false)
      return new Response('abc', { headers: { 'Content-Disposition': init.headers.get('test') ?? '' } })
    }
  })
  for (const [header, filename, expected] of [
    ["attachment; filename=a.csv; filename*=UTF-8'zh'%2Ftmp%2F%E8%A1%A8.csv", 'b.csv', '表.csv'],
    ["attachment; filename*=UTF-8''%ZZ; filename=\"a;b.csv\"", 'b.csv', 'a;b.csv'],
    ['attachment; filename="../../a.csv"', 'b.csv', 'a.csv'],
    ['attachment; filename=".."', 'b.csv', 'b.csv'],
    ['', undefined, 'foo bar.csv']
  ]) {
    const file = await client.download('/foo%20bar.csv?key=1#hash', { filename, headers: { test: header } })
    assert.equal(file.filename, expected)
    assert.equal(await file.blob.text(), 'abc')
  }
})

test('下载校验拒绝错误 JSON，允许正常 JSON、自定义校验和普通 Blob 请求', async () => {
  const errors = []
  const client = createHttpClient({
    onError: error => errors.push(error.type),
    fetcher: async url => {
      if (url === 'empty') return new Response(null, { status: 204 })
      if (url === 'problem') return new Response('{"detail":"denied"}', { headers: { 'Content-Type': 'application/problem+json' } })
      return Response.json(url === 'json' ? { data: 'ok' } : { code: 401, msg: 'expired' })
    }
  })
  await assert.rejects(client.download('error'), { type: 'BUSINESS', message: 'expired', status: 200, code: 401 })
  await assert.rejects(client.download('problem'), { type: 'BUSINESS', message: 'denied' })
  await assert.rejects(client.download('empty'), fails('PARSE'))
  assert.ok((await client.download('json')).blob instanceof Blob)
  assert.ok((await client.download('error', { validateDownload: () => true })).blob instanceof Blob)
  assert.ok(await client.get('error', { responseType: 'blob' }) instanceof Blob)
  await assert.rejects(client.download('json', { validateDownload: async blob => blob.type === 'image/png' }), fails('BUSINESS'))
  assert.deepEqual(errors, ['BUSINESS', 'BUSINESS', 'PARSE', 'BUSINESS'])
})

test('未知长度的进度节流保留最后一块，回调抛错和异步拒绝均不打断传输', async () => {
  const client = createHttpClient({
    fetcher: async () => new Response(new ReadableStream({
      start(stream) {
        for (let i = 0; i < 5; i++) stream.enqueue(Uint8Array.of(i))
        stream.close()
      }
    }))
  })
  for (const interval of [0, 10000]) {
    const events = []
    const file = await client.download('x', {
      progressInterval: interval,
      onDownloadProgress(p) {
        events.push([p.loaded, p.bytes])
        if (p.loaded === 1) throw Error('UI')
        return Promise.reject(Error('async UI'))
      }
    })
    assert.equal(file.blob.size, 5)
    assert.deepEqual(events, interval ? [[1, 1], [5, 4]] : [[1, 1], [2, 1], [3, 1], [4, 1], [5, 1]])
  }
})

test('上传速度、剩余秒数、节流、异常隔离和 XHR 最终 URL', async t => {
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  mockXHR(t, xhr => {
    xhr.responseURL = 'https://example.test/final'
    for (const [time, loaded] of [[100, 10], [200, 20], [400, 40], [410, 100]]) {
      clock = time
      xhr.upload.onprogress({ loaded, total: 100, lengthComputable: true })
    }
    xhr.upload.onload()
    xhr.response = new Blob(['{}'])
    xhr.onload()
  })
  const events = []
  const result = await createHttpClient().raw.upload('/file', new Blob(['x']), {
    onUploadProgress(p) { events.push(p); throw Error('UI') }
  })
  assert.deepEqual(events.map(p => p.bytes), [10, 30, 60])
  assert.equal(events[1].rate, 100)
  assert.equal(events[1].estimated, 0.6)
  assert.equal(events[2].estimated, 0)
  assert.equal(result.url, 'https://example.test/final')
  assert.equal(result.duration, 410)
})

test('下载空闲超时独立生效，收到数据时刷新，无需进度回调', async () => {
  let aborted
  const client = createHttpClient({
    timeout: 0, idleTimeout: 80,
    fetcher: async (url, { signal }) => {
      aborted = signal
      return new Response(new ReadableStream({
        start(stream) {
          if (url === 'stalled') return
          let n = 0
          const timer = setInterval(() => {
            stream.enqueue(Uint8Array.of(n++))
            if (n === 6) { clearInterval(timer); stream.close() }
          }, 20)
          signal.addEventListener('abort', () => clearInterval(timer))
        }
      }))
    }
  })
  await assert.rejects(client.download('stalled'), {
    type: 'TIMEOUT', code: 'IDLE_TIMEOUT', message: 'Transfer timed out due to inactivity'
  })
  assert.equal(aborted.aborted, true)
  assert.equal((await client.download('active')).blob.size, 6)
  await assert.rejects(client.download('active', { timeout: 50 }), { type: 'TIMEOUT', message: 'Request timed out' })
  await assert.rejects(client.get('x', { idleTimeout: -1 }), fails('CONFIG'))
  await assert.rejects(client.get('x', { progressInterval: NaN }), fails('CONFIG'))
})

test('上传停滞会中止 XHR，上传完成等待响应头时只受总超时限制', async t => {
  let active
  mockXHR(t, xhr => {
    active = xhr
    if (xhr.url === 'stalled') return
    xhr.upload.onload()
    setTimeout(() => {
      xhr.response = new Blob(['{}'])
      xhr.onload()
    }, 50)
  })
  const client = createHttpClient({ idleTimeout: 20, timeout: 500 })
  await assert.rejects(client.upload('stalled', new Blob(['abc'])), { type: 'TIMEOUT', code: 'IDLE_TIMEOUT' })
  assert.equal(active.aborted, true)
  assert.deepEqual(await client.upload('ok', new Blob(['abc'])), {})
})

test('动态地址、请求头和参数合并，不污染下次调用', async () => {
  let server = '/one'
  const client = createHttpClient({
    getBaseURL: () => server,
    headers: { 'X-Id': 'base' },
    params: { p: 1 },
    onRequest: async ({ headers }) => {
      headers.set('x-trace', 'demo')
    },
    fetcher: async (url, init) => json([url, init.headers.get('x-id'), init.headers.get('x-trace'), init.method])
  })
  assert.deepEqual(await client.put('x', {}, { headers: { 'x-id': 'item' }, params: { p: 2 } }), ['/one/x?p=2', 'item', 'demo', 'PUT'])
  server = '/two'
  assert.deepEqual(await client.delete('x'), ['/two/x?p=1', 'base', 'demo', 'DELETE'])
  assert.deepEqual(await client.patch('y', { value: 1 }, { baseURL: '/custom' }), ['/custom/y?p=1', 'base', 'demo', 'PATCH'])
})

test('文本、二进制、无内容、JSON 解析失败', async () => {
  const client = createHttpClient({ fetcher: async () => new Response('abc') })
  assert.equal(await client.get('x', { responseType: 'text' }), 'abc')
  assert.equal(await (await client.get('x', { responseType: 'blob' })).text(), 'abc')
  assert.deepEqual([...new Uint8Array(await client.get('x', { responseType: 'arrayBuffer' }))], [97, 98, 99])
  assert.equal(await client.head('x'), undefined)
  assert.equal(await client.get('x', { responseType: 'void' }), undefined)
  assert.equal(await createHttpClient({ fetcher: async () => new Response(null, { status: 204 }) }).delete('x'), undefined)
  await assert.rejects(client.get('x'), { type: 'PARSE', message: 'The response is not valid JSON' })
  await assert.rejects(client.request('x', { method: 'GET', body: {} }), {
    type: 'CONFIG', message: 'GET requests cannot have a body'
  })
  await assert.rejects(client.get('x', { timeout: -1 }), fails('CONFIG'))
})

test('HTTP、网络异常和静默日志互不覆盖', async () => {
  const errors = []
  const client = createHttpClient({
    fetcher: async url => {
      if (url === 'unreachable') throw new TypeError('unreachable')
      return new Response('Unavailable', { status: 503 })
    },
    onError: error => {
      errors.push(error.type)
      throw new Error('日志失败')
    }
  })
  await assert.rejects(client.get('x'), { type: 'HTTP', status: 503, data: 'Unavailable' })
  await assert.rejects(client.get('unreachable', { meta: { silent: true } }), fails('NETWORK'))
  assert.deepEqual(errors, ['HTTP'])
})

test('已取消请求不发送，进行中的取消传给底层 Fetch', async () => {
  const c = new AbortController()
  let calls = 0
  let downstream
  const client = createHttpClient({
    fetcher: (_, init) => {
      calls++
      downstream = init.signal
      return new Promise(() => {})
    }
  })
  c.abort()
  await assert.rejects(client.get('x', { signal: c.signal }), { type: 'ABORT', message: 'Request aborted' })
  assert.equal(calls, 0)
  const active = new AbortController()
  const request = client.get('y', { signal: active.signal, timeout: 0 })
  await Promise.resolve()
  active.abort()
  await assert.rejects(request, fails('ABORT'))
  assert.equal(calls, 1)
  assert.equal(downstream.aborted, true)
})

test('异步拦截器超时后不再发送请求', async () => {
  let resume
  let sent = false
  const client = createHttpClient({
    onRequest: () =>
      new Promise(resolve => {
        resume = resolve
      }),
    fetcher: async () => {
      sent = true
      return json([])
    }
  })
  await assert.rejects(client.get('x', { timeout: 15 }), fails('TIMEOUT'))
  resume()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(sent, false)
})

test('仅客户端来源和显式可信来源接收认证头，请求级 baseURL 不扩展信任', async () => {
  const client = createHttpClient({
    baseURL: 'https://api.example.test/v1',
    trustedOrigins: ['https://files.example.test:8443'],
    headers: { Authorization: 'Bearer placeholder', 'X-Trace': 'ok' },
    onRequest: ({ headers }) => headers.set('X-Api-Key', 'placeholder'),
    fetcher: async (_, init) => {
      assert.equal('trustedOrigins' in init, false)
      return json(['authorization', 'x-api-key', 'x-trace'].map(name => init.headers.has(name)))
    }
  })
  const allowed = [true, true, true]
  const stripped = [false, false, true]
  assert.throws(() => createHttpClient({ trustedOrigins: ['https://files.example.test/path'] }), fails('CONFIG'))
  assert.deepEqual(await client.get('https://other.test/report'), stripped)
  assert.deepEqual(await client.get('/report', { baseURL: 'https://other.test' }), stripped)
  assert.deepEqual(await client.get('https://api.example.test.other.test'), stripped)
  assert.deepEqual(await client.get('http://api.example.test/'), stripped)
  assert.deepEqual(await client.get('https://files.example.test'), stripped)
  assert.deepEqual(await client.get('https://files.example.test:8443/path'), allowed)
  assert.deepEqual(await client.get('https://api.example.test:443/items'), allowed)
  assert.deepEqual(await client.get('items'), allowed)
})

test('相对地址保留认证头，动态服务地址和协议相对地址按来源隔离', async () => {
  let baseURL = '/api'
  const client = createHttpClient({
    getBaseURL: () => baseURL,
    headers: { Authorization: 'Bearer placeholder' },
    fetcher: async (_, init) => json(init.headers.has('authorization'))
  })
  assert.equal(await client.get('/list'), true)
  assert.equal(await client.get('//other.test/list'), false)
  assert.equal(await client.get('https://other.test/list'), false)
  baseURL = 'https://api.example.test'
  assert.equal(await client.get('list', { baseURL: 'https://api.example.test/v2' }), true)
  assert.equal(await client.get('list', { baseURL: 'https://other.test' }), false)
})

test('XHR 跨来源过滤认证头并使用文件 MIME 类型', async t => {
  mockXHR(t, xhr => {
    assert.equal(xhr.headers.has('Authorization'), false)
    assert.equal(xhr.headers.get('Content-Type'), 'text/csv')
    xhr.response = new Blob(['{}'])
    xhr.onload()
  })
  const client = createHttpClient({
    getBaseURL: () => 'https://api.example.test',
    headers: { 'Content-Type': 'application/json' },
    onRequest: ({ headers }) => headers.set('Authorization', 'Bearer placeholder')
  })
  await client.upload('https://files.example.test', new Blob(['a,b'], { type: 'text/csv' }), { onUploadProgress() {} })
})

test('显式请求头优先于文件 MIME，文件 MIME 优先于客户端默认类型', async () => {
  const client = createHttpClient({
    headers: { 'Content-Type': 'application/json' },
    fetcher: async (_, init) => json(init.headers.get('Content-Type'))
  })
  const csv = new Blob(['a,b'], { type: 'text/csv' })
  assert.equal(await client.upload('x', csv), 'text/csv')
  assert.equal(await client.upload('x', csv, { headers: { 'content-type': 'text/plain' } }), 'text/plain')
  assert.equal(await client.post('x', {}), 'application/json')
})

test('XHR 下载计时从收到响应头开始，排除上传和服务端等待时间', async t => {
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  mockXHR(t, xhr => {
    clock = 1000
    xhr.upload.onload()
    clock = 10000
    xhr.readyState = 2
    xhr.onreadystatechange()
    clock = 10100
    xhr.onprogress({ loaded: 100000, total: 1000000, lengthComputable: true })
    clock = 11000
    xhr.onprogress({ loaded: 1000000, total: 1000000, lengthComputable: true })
    xhr.response = new Blob([new Uint8Array(1000000)])
    xhr.onload()
  })
  const down = []
  await createHttpClient().upload('x', new Blob(['x']), {
    responseType: 'blob', onUploadProgress() {}, onDownloadProgress: p => down.push(p)
  })
  assert.deepEqual(down.map(p => [p.rate, p.estimated]), [[1000000, 0.9], [1000000, 0]])
})

test('下载允许日志 JSON，拒绝登录页和标成二进制的错误 JSON，可自定义校验', async () => {
  const download = (text, type, options) => createHttpClient({
    fetcher: async () => new Response(text, { headers: { 'Content-Type': type } })
  }).download('report', options)
  const log = '{"error":"timeout","count":8}'
  const problem = '{"code":401,"msg":"expired"}'
  const page = '<!doctype html><html>login</html>'
  const binary = 'application/octet-stream'
  assert.equal(await (await download(log, 'application/json')).blob.text(), log)
  await assert.rejects(download(page, 'text/html; charset=utf-8'), fails('BUSINESS'))
  await assert.rejects(download(page, binary), fails('BUSINESS'))
  await assert.rejects(download('  ' + problem, binary), { type: 'BUSINESS', code: 401 })
  assert.equal(await (await download('{not json', binary)).blob.text(), '{not json')
  assert.equal(await (await download(page, 'text/html', { validateDownload: () => true })).blob.text(), page)
})

test('内置下载错误使用英文，服务端返回的错误消息保持原文', async () => {
  const client = createHttpClient({
    fetcher: async path => Response.json(path === '/report' ? { success: false } : { code: 403, msg: '无权下载' })
  })
  await assert.rejects(client.download('/report'), { type: 'BUSINESS', message: 'Download failed' })
  await assert.rejects(client.download('/denied'), { type: 'BUSINESS', code: 403, message: '无权下载' })
})
