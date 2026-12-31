# Fetchstride

**English** | [Simplified Chinese](./README.md)

## Usage

Install the package in your browser project.

```sh
npm install fetchstride
```

Create `http.ts` and configure a shared client.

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

By default, the client sends authentication headers only to the origin of its `baseURL` or the URL returned by `getBaseURL()`. A relative base URL uses the current page’s origin. To trust another service, set `trustedOrigins: ['https://files.example.com']` when creating the client. Specify the scheme, host, and optional port only.

Before sending a request to an untrusted origin, the client removes `Authorization`, `Proxy-Authorization`, `Cookie`, `X-Api-Key`, and `X-Auth-Token`, including headers added by `onRequest`. A per-request `baseURL` does not extend the trusted list. This check applies to the initial URL. Avoid cross-origin redirects when sending custom API keys. The browser handles automatic cookies according to `credentials` and its cookie policies.

### Send requests

```ts
import { http, type User } from './http'

const users = await http.get<User[]>('/users', { params: { page: 1, limit: 20 } })
const user = await http.post<User>('/users', { name: 'Alex' })
await http.patch<User>(`/users/${user.id}`, { name: 'Sam' })
await http.put<User>(`/users/${user.id}`, { id: user.id, name: 'Casey' })
await http.delete<void>(`/users/${user.id}`, { responseType: 'void' })
```

The client parses JSON by default. Set `responseType` to `text`, `blob`, `arrayBuffer`, or `void` for text, files, binary data, or empty responses. Use `http.raw` to access the status code, headers, and elapsed time in milliseconds.

```ts
const res = await http.raw.get<User[]>('/users', { params: { page: 1 } })
console.log(res.data, res.status, res.headers.get('X-Total-Count'), res.duration)
```

### Upload and download files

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

- `http.upload` sends `FormData`, `File`, or `Blob` via POST. Let the browser set `Content-Type` for `FormData`. For a `File` or `Blob`, the client uses the request’s explicit `Content-Type` first, then the file’s nonempty MIME type, then the client default. After upload progress reaches 100%, wait for the server response before reporting success.
- `http.download` uses GET. It reads the filename from `Content-Disposition`, then falls back to the `filename` option or the last URL path segment. For cross-origin downloads, expose `Content-Disposition` on the server. By default, the client rejects HTML pages and `application/problem+json` responses. It checks JSON payloads up to 1 MiB for errors, including binary responses whose first 512 bytes indicate a JSON object. An `error` field alone does not cause a rejection.
- Supply `validateDownload` to replace the built-in checks. For example, `validateDownload: blob => blob.type.startsWith('text/html')` accepts only HTML. Returning `false` raises a `BUSINESS` error.
- `loaded` is the number of bytes transferred so far, `total` is the total size in bytes, and `bytes` is the number transferred since the previous update. `rate` is measured in bytes per second. `estimated` is the number of seconds remaining. When the total size is unknown, `total`, `percent`, and `estimated` are `undefined`. Progress updates are throttled to one every 250 ms by default, with immediate first and final updates. Set `progressInterval: 0` to disable throttling.
- `timeout` limits the entire request and defaults to 10 seconds. `idleTimeout` limits how long a transfer can stall and is disabled by default. Both options take milliseconds. Set either to `0` to disable it. After the upload finishes, only `timeout` applies while waiting for response headers.
- Requests with a body use `XMLHttpRequest` when upload progress or an idle timeout is enabled. These requests cannot use a custom `fetcher`, block redirects, or set `credentials: 'omit'`.

### Cancel requests and handle errors

```ts
import { HttpError } from 'fetchstride'

const controller = new AbortController()
const pending = http.get<User[]>('/users', { signal: controller.signal })
controller.abort() // In a UI, call this from the cancel button handler.

try {
  await pending
} catch (error) {
  if (!(error instanceof HttpError) || error.type !== 'ABORT') throw error
}
```

Read `error.status` for the HTTP status code. Both overall and idle timeouts set `error.type` to `TIMEOUT`. An idle timeout also sets `error.code` to `IDLE_TIMEOUT`.

## TanStack Query integration

Create `users.ts` next to `http.ts`. Include the query parameters in `queryKey` and pass the `signal` provided by TanStack Query to the HTTP client. A successful query must return data. Convert `undefined` to `null` for empty responses.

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

Run `npm install @tanstack/react-query` and wrap the root component in `QueryClientProvider`.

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

  if (isPending) return <p>Loading…</p>
  if (isError) return <p>Could not load users.</p>
  return <>
    <button disabled={add.isPending} onClick={() => add.mutate('Alex')}>Add user</button>
    {data.map(user => <p key={user.id}>{user.name}</p>)}
  </>
}

export default function App() {
  return <QueryClientProvider client={client}><Users /></QueryClientProvider>
}
```

### Vue Query

Run `npm install @tanstack/vue-query` and register the plugin in `main.ts`.

```ts
import { createApp } from 'vue'
import { VueQueryPlugin } from '@tanstack/vue-query'
import App from './App.vue'

createApp(App).use(VueQueryPlugin).mount('#app')
```

Use `App.vue` to list and add users. After a successful mutation, invalidate the users query to refresh the list.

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
  <button :disabled="saving" @click="mutate('Alex')">Add user</button>
  <p v-if="isPending">Loading…</p>
  <p v-else-if="isError">Could not load users.</p>
  <ul v-else>
    <li v-for="user in data" :key="user.id">{{ user.name }}</li>
  </ul>
</template>
```
