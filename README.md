# Fetchstride

[English](./README.en.md) | **简体中文**

## 如何使用

在浏览器项目中安装依赖。

```sh
npm install fetchstride
```

新建 `http.ts`，配置可复用的请求实例。

```ts
import { createHttpClient } from 'fetchstride'

export interface User {
  id: number
  name: string
}

export const http = createHttpClient({
  baseURL: '/api',
  timeout: 10_000,
  headers: { Accept: 'application/json' },
  onRequest({ headers }) {
    headers.set('X-Client', 'web')
  },
  onError(error) {
    console.warn(error.type, error.status, error.duration)
  }
})
```

默认仅向客户端 `baseURL`（或 `getBaseURL()`）对应的来源发送认证头。使用相对地址时，以当前页面来源为准。若还需向其他服务发送认证头，在创建实例时设置 `trustedOrigins: ['https://files.example.com']`，只填写协议、主机和端口。

发送前会过滤不受信任目标的 `Authorization`、`Proxy-Authorization`、`Cookie`、`X-Api-Key` 和 `X-Auth-Token`，包括拦截器写入的这些头。请求级 `baseURL` 不会扩大信任范围。此检查针对初始请求地址。使用自定义密钥头时，应避免跨来源重定向。浏览器自动携带的 Cookie 由 `credentials` 及浏览器策略控制。

### 发送请求

```ts
import { http, type User } from './http'

const users = await http.get<User[]>('/users', { params: { page: 1, limit: 20 } })
const user = await http.post<User>('/users', { name: '小林' })
await http.patch<User>(`/users/${user.id}`, { name: '小陈' })
await http.put<User>(`/users/${user.id}`, { id: user.id, name: '小李' })
await http.delete<void>(`/users/${user.id}`, { responseType: 'void' })
```

默认按 JSON 解析响应。纯文本、文件、二进制数据和空响应可分别指定 `text`、`blob`、`arrayBuffer`、`void`。需要状态码、响应头或耗时（毫秒）时使用 `http.raw`。

```ts
const res = await http.raw.get<User[]>('/users', { params: { page: 1 } })
console.log(res.data, res.status, res.headers.get('X-Total-Count'), res.duration)
```

### 上传和下载文件

```ts
const transfer = { timeout: 300_000, idleTimeout: 30_000, progressInterval: 250 }

async function uploadFile(file: File) {
  const form = new FormData()
  form.append('file', file)
  return http.upload<{ url: string }>('/files', form, {
    ...transfer,
    onUploadProgress({ loaded, percent, rate, estimated }) {
      console.log({ loaded, percent, rate, estimated })
    }
  })
}

const { blob, filename } = await http.download('/reports/monthly', {
  ...transfer,
  filename: 'report.csv',
  onDownloadProgress({ loaded, total }) {
    console.log(loaded, total)
  }
})

const link = document.createElement('a')
link.href = URL.createObjectURL(blob)
link.download = filename
link.click()
setTimeout(() => URL.revokeObjectURL(link.href), 1000)
```

- 上传使用 POST，支持 FormData、File 和 Blob。发送 FormData 时让浏览器生成 Content-Type。直接发送 File 或 Blob 时，Content-Type 优先使用请求中指定的值，其次是文件的非空 MIME 类型，最后使用实例默认值。进度达到 100% 后仍需等待请求返回。
- 下载使用 GET。优先读取 Content-Disposition 中的文件名，缺失时使用 `filename` 或 URL 末段。跨域时请在服务端暴露 Content-Disposition。默认拦截 HTML 页面和 `application/problem+json`，并检查 1 MiB 以内的 JSON 错误响应，包括标成二进制、前 512 字节能识别出 JSON 对象的文件。仅出现 `error` 字段不会触发错误。
- 需要下载 HTML 或使用其他业务规则时，传入 `validateDownload` 替代内置检测。例如 `validateDownload: blob => blob.type.startsWith('text/html')` 只允许 HTML。返回 false 会抛出 BUSINESS 错误。
- `loaded`、`total`、`bytes` 分别为累计、总计和本次新增字节数。`rate` 为字节/秒，`estimated` 为剩余秒数。总大小未知时 `total`、`percent` 和 `estimated` 为 undefined。进度默认每 250 毫秒最多通知一次，首尾进度及时通知。设置 `progressInterval: 0` 可关闭节流。
- `timeout` 限制总耗时，默认 10 秒。`idleTimeout` 限制传输停滞时间，默认关闭。两者以毫秒计，0 表示关闭。上传完毕后等待服务端返回响应头的时间只受总超时限制。
- 有请求体且启用上传进度或空闲超时时使用 XMLHttpRequest，此时不能同时使用自定义 fetcher、禁止重定向或 `credentials: 'omit'`。

### 取消请求与处理错误

```ts
import { HttpError } from 'fetchstride'

const controller = new AbortController()
const pending = http.get<User[]>('/users', { signal: controller.signal })
controller.abort() // 实际使用时放在取消按钮的事件处理函数中

try {
  await pending
} catch (error) {
  if (!(error instanceof HttpError) || error.type !== 'ABORT') throw error
}
```

HTTP 错误通过 `error.status` 读取状态码。总超时和空闲超时的 `error.type` 均为 `TIMEOUT`，后者的 `error.code` 为 `IDLE_TIMEOUT`。

## 如何接入 TanStack Query

在 `http.ts` 同目录创建 `users.ts`。将查询参数放入 `queryKey`，把 TanStack Query 提供的 `signal` 传给请求。查询成功时需要返回数据，空响应可转换为 `null`。

```ts
import { http, type User } from './http'

export const usersQuery = (page: number) => ({
  queryKey: ['users', { page }] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    http.get<User[]>('/users', { params: { page }, signal }),
  staleTime: 60_000
})

export const createUser = (name: string) => http.post<User>('/users', { name })
```

### React Query

运行 `npm install @tanstack/react-query`，在应用根组件注册 QueryClientProvider。

```tsx
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createUser, usersQuery } from './users'

const client = new QueryClient()

function Users() {
  const queryClient = useQueryClient()
  const { data, isPending, isError } = useQuery(usersQuery(1))
  const add = useMutation({
    mutationFn: createUser,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['users'] })
  })

  if (isPending) return <p>加载中…</p>
  if (isError) return <p>加载失败</p>
  return <>
    <button disabled={add.isPending} onClick={() => add.mutate('小林')}>添加用户</button>
    {data.map(user => <p key={user.id}>{user.name}</p>)}
  </>
}

export default function App() {
  return <QueryClientProvider client={client}><Users /></QueryClientProvider>
}
```

### Vue Query

运行 `npm install @tanstack/vue-query`，在 `main.ts` 中注册插件。

```ts
import { createApp } from 'vue'
import { VueQueryPlugin } from '@tanstack/vue-query'
import App from './App.vue'

createApp(App).use(VueQueryPlugin).mount('#app')
```

在 `App.vue` 中查询和新增用户。新增成功后刷新用户列表。

```vue
<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query'
import { createUser, usersQuery } from './users'

const client = useQueryClient()
const { data, isPending, isError } = useQuery(usersQuery(1))
const { mutate, isPending: saving } = useMutation({
  mutationFn: createUser,
  onSuccess: () => client.invalidateQueries({ queryKey: ['users'] })
})
</script>

<template>
  <button :disabled="saving" @click="mutate('小林')">添加用户</button>
  <p v-if="isPending">加载中…</p>
  <p v-else-if="isError">加载失败</p>
  <ul v-else>
    <li v-for="user in data" :key="user.id">{{ user.name }}</li>
  </ul>
</template>
```
