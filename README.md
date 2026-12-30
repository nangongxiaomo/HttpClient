# Fetch HttpClient

通用层只依赖浏览器原生接口。导视适配层可选。目录内没有项目密钥，也不依赖 Vue 或 Pinia。

## 文件和运行方式

- `HttpClient.ts` 提供 createHttpClient、HttpError 和配置类型。只需要通用请求时，复制这一个文件即可。
- `kiosk.ts` 为导视项目创建在线 apiClient 和离线 jsonClient。与核心文件放在同一个目录。
- `HttpClient.test.mjs` 使用 Node 自带测试工具、模拟响应和本机回环 HTTP 服务。
- `package.json` 只声明 TypeScript 开发依赖。使用 Node 20+，在这个目录运行 `npm install` 和 `npm test`。单独运行 `npm run build` 生成 dist 下的 ESM 和类型声明。

## 通用请求

```ts
import { createHttpClient, HttpError } from './HttpClient'

interface Movie { filmId: number; name: string }

const http = createHttpClient({
  baseURL: '/api',
  timeout: 10000,
  headers: { Accept: 'application/json' },
  onRequest({ headers }) {
    headers.set('X-Client', 'kiosk')
  },
  onError(error) {
    console.warn(error.type, error.status, error.code)
  }
})

const controller = new AbortController()
const movies = await http.get<Movie[]>('/movies', {
  params: { page: 1, category: ['A', 'B'] },
  signal: controller.signal
})
const created = await http.post<Movie>('/movies', { name: '示例' })
await http.patch<Movie>('/movies/1', { name: '更新' })
await http.put<Movie>('/movies/1', { filmId: 1, name: '完整数据' })
await http.delete<void>('/movies/1', { responseType: 'void' })
const image = await http.get<Blob>('/poster', { responseType: 'blob' })

const form = new FormData()
form.append('file', image, 'poster.jpg')
await http.post('/upload', form)
```

- get、head 和 delete 的第二个参数是配置。delete 的请求体用配置的 body 传入。post、put、patch 的第二个参数是请求体，第三个是配置。通用入口是 `http.request<T>(path, { method, body, ...options })`。
- URL 优先级为完整请求地址、请求级 baseURL、实例 getBaseURL()、实例 baseURL。baseURL 只填路径或服务地址，查询与片段放在 path。数组输出重复键，跳过 null 和 undefined，保留 0、false 与空字符串。
- 普通对象按 JSON 发送。FormData 自动清理 Content-Type，浏览器生成 boundary。也支持字符串、URLSearchParams、Blob、ArrayBuffer 和视图。拦截器中请勿再次给 FormData 强行设置 Content-Type。
- 默认解析 JSON。另支持 text、blob、arrayBuffer 和 void。HEAD、204、205 返回 undefined。无内容的 200 请显式指定 void。泛型描述解析和拦截后的最终值，不负责运行时校验。
- onRequest 可通过 headers.set 修改请求头，可返回 Promise。onResponse 收到已解析的 data 和已消费正文的 response，需要返回最终值。onError 仅用于观测，不会吞掉原始错误。meta.silent 跳过错误回调，主动取消始终不触发该回调。
- timeout 单位为毫秒，0 关闭超时。调用方使用 AbortController.abort() 取消。超时覆盖等待拦截器、网络及响应体读取，不能抢占同步计算。缺少 AbortController 的旧 WebView 可结束等待，但无法保证终止底层传输。异步拦截器如有自己的 I/O，请继续传递 context.signal。
- HttpError.type 可为 CONFIG、NETWORK、TIMEOUT、ABORT、HTTP、BUSINESS、PARSE、UNKNOWN。HTTP 状态码放在 status，业务码放在 code。错误可能携带响应内容，避免记录敏感数据。

## 完整响应与耗时

```ts
const result = await http.raw.get<Movie[]>('/movies', { params: { page: 1 } })
console.log(result.data, result.status, result.statusText, result.url)
console.log(result.headers.get('X-Total-Count'), result.duration)
```

普通方法仍只返回数据。`http.raw` 提供 request、get、head、post、put、patch、delete 和 upload。返回的 `HttpResponse<T>` 包含响应拦截器处理后的 data，最终 URL 不可用时回退到请求 URL。HTTP 错误仍抛出 HttpError。

duration 单位为毫秒。完整响应统计到异步响应拦截器完成，onResponse 的 context.duration 统计到进入该拦截器前，失败时可读取 error.duration。

## 文件传输进度

```ts
const transfer = { timeout: 300000, idleTimeout: 30000, progressInterval: 250 }
const { blob, filename } = await http.download('/reports/monthly', {
  ...transfer,
  filename: 'report.csv',
  onDownloadProgress({ loaded, percent, rate, estimated }) {
    console.log(percent === undefined ? `${loaded} 字节` : `${percent.toFixed(1)}%`)
    if (rate !== undefined) console.log(rate, '字节/秒')
    if (estimated !== undefined) console.log(estimated, '秒')
  }
})

const upload = new FormData()
upload.append('file', blob, filename)
await http.upload('/upload', upload, {
  ...transfer,
  onUploadProgress({ loaded, total, bytes }) {
    console.log('已发送', loaded, '总计', total, '本次新增', bytes)
  }
})
```

- `upload` 用 POST 原样发送 FormData、Blob 或 File。需要表单字段时自行构造 FormData。进度包含表单边界等开销，发送到 100% 后仍需等待服务端返回。其他方法也支持进度回调。
- `download` 用 GET 返回 `{ blob, filename }`，由调用方保存。它需要响应拦截器返回 Blob，完整文件会在返回前读完。文件名优先使用 Content-Disposition 的 UTF-8 filename*、filename，然后依次回退到配置的 filename、URL 末段、download。跨域时服务端需通过 Access-Control-Expose-Headers 暴露 Content-Disposition。
- 下载时默认拒绝无正文的 204、205 和 application/problem+json。对不超过 1 MiB 的 JSON 类型响应，检查无效 JSON 和常见错误字段（success 为 false、有非空 error、或 code 至少为 400 且带消息）。业务约定不同可传入 `validateDownload: async (blob, response) => blob.type === 'application/pdf'` 替代内置 JSON 检测。返回 false 会抛出 BUSINESS，也可自行抛出 HttpError。普通 `get` 的 blob 模式不做此校验。
- 两个回调可同时设置。TransferProgress 的 loaded、total、bytes 单位为字节。无法确定总大小时 lengthComputable 为 false，total、percent 和 estimated 均为 undefined。rate 为平滑后的字节/秒，样本不足时可能缺失。estimated 为剩余秒数。progressInterval 默认 250 毫秒，0 表示逐次通知。首个进度和结束时尚未通知的进度立即发送。回调抛错或返回被拒绝的 Promise 不影响传输。
- 默认总超时 timeout 为 10000 毫秒，idleTimeout 默认关闭，分别设 0 可关闭对应限制。空闲计时从发送开始，每次传输活动刷新，不受通知节流影响。XHR 请求体发完到收到响应头期间只计总超时，建议保留合理的总时限。空闲超时的错误类型为 TIMEOUT，code 为 IDLE_TIMEOUT。
- 下载通过 Fetch 和 TransformStream 读取。检测到压缩编码或缺少 Content-Length 时仅报告已读字节、增量和可用的速率。HEAD、204、205 和 void 跳过下载进度。
- 有请求体且设置 onUploadProgress 或启用 idleTimeout 时使用 XMLHttpRequest。此时支持 headers、signal、timeout 和 credentials: 'include'。跨域上传可能触发预检。自定义 fetcher、禁止重定向、credentials: 'omit' 等 XHR 无法等价执行的配置会返回 CONFIG。

## 接入当前导视项目

将两个 TS 文件复制到 `src/http/fetch/`，在同目录的入口模块按以下方式连接已有的设备配置和签名工具。kiosk.ts 内使用 .js 模块说明符，TypeScript 的 Bundler 解析和 Vite 会解析到对应 TS 源文件。

```ts
import { useRootStore } from '@/stores/root'
import { SignUtil } from '@/utils/Class/SignUtil'
import { createKioskClients } from './kiosk'

export const { apiClient, jsonClient } = createKioskClients({
  getDevice: () => useRootStore().device,
  sign: (activationCode, projectCode, ts) => SignUtil.buildSk(activationCode, projectCode, ts),
  getSourcePrefix: () => import.meta.env.DEV ? useRootStore().sourcePrefix : './static/offline'
})
```

在线地址使用设备 iotserverForDevice 加 /api。设置 meta.auth 后按原协议发送 sign、timestrap 和 projectCode。签名请求仅允许配置的 HTTP(S) 服务源，禁止重定向。无签名的外部 Mock 建议使用独立的通用实例。不会自动刷新凭证。

普通业务响应要求数字 code 为 200，返回 data。meta.isWritten 保留原始结构。meta.isModel 合并 content、entryCode、modelCode 和 machineCodeList。两种实例都会为对象内的相对媒体资源补前缀。离线根目录默认 ./static/offline，请确认原生壳允许 Fetch 读取本地资源。

```ts
const config = await jsonClient.get<Config[]>('getConfig.json', { meta: { isModel: true } })
const map = await jsonClient.get<{ mapData: string }>('getMap.json')
```

## Vue Query 可选示例

下面的代码放在已注册 VueQueryPlugin 的项目中。缓存、请求去重和重试由 Query 统一处理。

```ts
import { queryOptions, useQuery } from '@tanstack/vue-query'
import { useRootStore } from '@/stores/root'
import { apiClient } from '@/http/fetch'
import { HttpError } from '@/http/fetch/HttpClient'

const movieList = (projectCode: string) => queryOptions({
  queryKey: ['movie', projectCode, 'list'] as const,
  enabled: Boolean(projectCode),
  queryFn: ({ signal }) => apiClient.get<MovieInfo[]>('/data/v1/thirdPartyService/bynMovieList', {
    params: { projectCode },
    signal,
    meta: { auth: true }
  }),
  staleTime: 5 * 60_000,
  retry: (count, error) => count < 1 && error instanceof HttpError &&
    (error.type === 'NETWORK' || error.type === 'TIMEOUT' || (error.type === 'HTTP' && (error.status ?? 0) >= 500))
})

const store = useRootStore()
const { data, isLoading, isError } = useQuery(computed(() => movieList(store.device.projectCode)))
```

离线 JSON 接入 Query 时可设 networkMode 为 'always'。写操作默认不自动重试。若接口返回 204，请先在 queryFn 中把 undefined 转成 null 或其他明确值。
