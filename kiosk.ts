import { createHttpClient, HttpError } from './HttpClient.js'
import type { ClientOptions, ResponseContext } from './HttpClient.js'

export interface DeviceInfo {
  iotserverForDevice: string
  projectCode: string
  activationCode: string
}

export interface KioskOptions {
  getDevice: () => DeviceInfo
  /** 使用项目的 SignUtil.buildSk。保留 lambda 调用，避免丢失静态方法中的 this。 */
  sign: (activationCode: string, projectCode: string, timestamp: string) => string | Promise<string>
  offlineBase?: string
  getSourcePrefix?: () => string
  onError?: ClientOptions['onError']
  fetcher?: ClientOptions['fetcher']
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function mergeEntries(data: unknown) {
  if (!Array.isArray(data)) throw new HttpError('PARSE', '模型数据应为数组')
  return data.map(item => {
    if (!record(item) || !record(item.content)) throw new HttpError('PARSE', '模型缺少 content 对象')
    const { content, entryCode, modelCode, machineCodeList = null } = item
    return { ...content, entryCode, modelCode, machineCodeList }
  })
}

function prefixAssets(data: unknown, prefix: string): unknown {
  if (!prefix) return data
  // 只遍历刚解析出的 JSON，跳过完整 URL、协议相对 URL、普通文字。
  const base = prefix.replace(/\/+$/, '')
  const resource = /^\/(?!\/).+\.(gif|png|jpe?g|webp|mp4|mp3|glb)(?:[?#].*)?$/i
  function walk(node: unknown): void {
    if (node === null || typeof node !== 'object') return
    const target = node as Record<string, unknown>
    for (const key of Object.keys(target)) {
      const value = target[key]
      if (typeof value === 'string' && resource.test(value)) target[key] = base + value
      else if (typeof value === 'object') walk(value)
    }
  }
  walk(data)
  return data
}

export function createKioskClients(config: KioskOptions) {
  const offlineBase = (config.offlineBase ?? './static/offline').replace(/\/+$/, '')
  function unwrap({ data, options, response, method }: ResponseContext) {
    if (options.responseType !== 'json' || method === 'HEAD' || response.status === 204 || response.status === 205) return data
    const prefix = config.getSourcePrefix?.() ?? offlineBase
    if (options.meta?.isWritten) return prefixAssets(data, prefix)
    if (!record(data) || (typeof data.code !== 'number' && typeof data.code !== 'string')) {
      throw new HttpError('PARSE', '响应缺少业务状态码', { status: response.status })
    }
    if (data.code !== 200) {
      throw new HttpError('BUSINESS', typeof data.msg === 'string' ? data.msg : '接口返回业务错误', {
        status: response.status,
        code: data.code,
        data: data.data
      })
    }
    if (!('data' in data)) throw new HttpError('PARSE', '响应缺少 data 字段')
    return prefixAssets(options.meta?.isModel ? mergeEntries(data.data) : data.data, prefix)
  }

  const common = { fetcher: config.fetcher, onError: config.onError, onResponse: unwrap }
  const apiClient = createHttpClient({
    ...common,
    getBaseURL: () => config.getDevice().iotserverForDevice.replace(/\/+$/, '') + '/api',
    timeout: 10000,
    redirect: 'error',
    async onRequest({ url, headers, options }) {
      if (!options.meta?.auth) return
      const { activationCode, projectCode, iotserverForDevice } = config.getDevice()
      const target = new URL(url)
      const server = new URL(iotserverForDevice)
      if (
        !['https:', 'http:'].includes(server.protocol) ||
        target.origin !== server.origin ||
        target.username ||
        target.password ||
        options.redirect !== 'error'
      ) {
        throw new HttpError('CONFIG', '签名请求只允许直连设备配置的服务源')
      }
      if (!activationCode || !projectCode) throw new HttpError('CONFIG', '缺少设备激活码或项目编号')
      const timestamp = Date.now().toString()
      const signature = await config.sign(activationCode, projectCode, timestamp)
      if (!signature) throw new HttpError('CONFIG', '签名结果为空')
      headers.set('sign', signature)
      headers.set('timestrap', timestamp)
      headers.set('projectCode', projectCode)
    }
  })
  const jsonClient = createHttpClient({
    ...common,
    baseURL: offlineBase + '/JSON/',
    timeout: 5000
  })
  return { apiClient, jsonClient }
}
