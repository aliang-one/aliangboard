// YAML apply 内核(2026-08-28 自 index.mjs 抽出,全资源 YAML 创建):
// /api/apply 与工作台(applyYamlPartial)共用;deps 注入便于单测(api-key-tools 同款模式)。
// ns 缺省链:显式 metadata.namespace > defaultNs > 'default';集群级 kind 忽略后两者
// (namespaced 优先取集群 discovery,对 CRD 权威;discovery 不可用/不可解析时内置 kind
// 走 KIND_API 静态兜底——issue#24:反代/SSO 吃掉 discovery 响应不再误判 kind 未知)。
import { loadAll as yamlLoadAll } from 'js-yaml'
import { createTtlStore } from './state/kernel.mjs'
import { KIND_API } from './kind-paths.mjs'

// 静态兜底表(issue#24):discovery 不可用(请求失败)或不可解析(反代/SSO 把 discovery
// 端点吃成登录页等非 discovery 文档)时,K8s 内置 kind 的资源名与 namespaced 语义从
// KIND_API 单源派生。key 前缀段与文档 apiVersion 推导路径严格一致才兜底(防版本张冠
// 李戴);CRD/未知 kind 无静态真相,维持 fail-closed(报错带响应诊断)。
const STATIC_DISCOVERY = new Map(
  Object.entries(KIND_API).map(([plural, e]) => [`${e.prefix}|${e.kind}`, { name: plural, namespaced: e.ns, kind: e.kind }])
)

// ns 解析单一事实源(applyYaml/applyYamlPartial 与 /api/apply 授权门共用;禁止各自内联 || 链,防漂移):
// 显式 metadata.namespace > defaultNs > 'default';集群级 kind(discovery namespaced=false)返回 undefined。
export function resolveApplyNamespace(object, resource, defaultNs) {
  if (!resource.namespaced) return undefined
  return object.metadata.namespace || defaultNs || 'default'
}

// 逐文档解析 ns(/api/apply 授权门用;resolveApplyNamespace 的批量形态,单一同源):
// resourceFor(object, index) 回 discovery 资源项(namespaced 字段)或 null(不可发现)。
// 返回逐文档:string=该 ns 需 operate 门;undefined=集群级 kind(null-ns 门);null=不可发现
// (缺 kind/apiVersion 或集群未收录)→ 调用方跳过,applyYaml 以原语义失败。
export function applyDocNamespaces(objects, defaultNs, resourceFor) {
  return (objects || []).map((object, i) => {
    const resource = resourceFor(object, i)
    return resource ? resolveApplyNamespace(object, resource, defaultNs) : null
  })
}

export function createApplyYaml({ requestKubernetes }) {
  // 工厂内 discovery 缓存(准静态:集群 API 资源清单不随请求变,ttl=null 永不过期,与原 Map 同语义)。
  const discoveryCache = createTtlStore({ name: 'applyYamlDiscovery', domain: 'apply', ttlMs: null })

  async function discoverResource(session, object) {
    const apiVersion = String(object.apiVersion || '')
    const [group, version] = apiVersion.includes('/') ? apiVersion.split('/', 2) : ['', apiVersion]
    if (!version) throw new Error('YAML 缺少 apiVersion')
    const prefix = group ? `/apis/${group}/${version}` : `/api/${version}`
    // 兜底命中条件:文档 apiVersion 推导路径与 KIND_API prefix 一致(版本不符不兜底)。
    const fallback = STATIC_DISCOVERY.get(`${prefix}|${object.kind}`)
    const cacheKey = `${session.apiServer}:${apiVersion}`
    let resources = discoveryCache.get(cacheKey)
    if (!resources) {
      let response
      try {
        response = await requestKubernetes(session, prefix)
      } catch (e) {
        // discovery 请求失败(网络/RBAC 403…):内置 kind 走静态兜底(后续 PATCH 仍受
        // apiserver RBAC 终审,ns 门语义不变);无兜底则原样抛,保留上游错误原文语义。
        if (fallback) return { group, version, resource: fallback }
        throw e
      }
      const body = response.body
      if (!Array.isArray(body?.resources)) {
        // 200 但非 discovery 文档(issue#24:parseResponseBody 对非 JSON content-type 回
        // 原始文本,body?.resources 为 undefined,旧代码静默按空表处理→kind 误判「未知」
        // →/api/apply 门 403)。同上兜底;不可解析结果不进缓存(防毒空表,上游恢复即生效)。
        if (fallback) return { group, version, resource: fallback }
        const ct = response.headers?.get?.('content-type') || '未知'
        const snippet = String(body ?? '').replace(/\s+/g, ' ').slice(0, 80)
        throw new Error(`集群 discovery 响应异常: ${prefix} 返回了非 discovery 文档(content-type ${ct},片段「${snippet}」),无法确认 ${object.kind} (${apiVersion}) 的资源信息——请检查集群 API 地址是否经反向代理/SSO 改写了 discovery 响应`)
      }
      resources = body.resources
      discoveryCache.set(cacheKey, resources)
    }
    const resource = resources.find(item => item.kind === object.kind && !item.name.includes('/'))
    if (!resource) {
      // discovery 文档正常但未收录该 kind:内置 kind 仍兜底(极旧/裁剪版 apiserver);
      // 真不存在时由 apiserver 对后续 PATCH 给出权威 404。拼错的 kind 不在表内→原语义。
      if (fallback) return { group, version, resource: fallback }
      throw new Error(`集群未发现资源类型 ${object.kind} (${apiVersion})`)
    }
    return { group, version, resource }
  }

  async function applyObjects(session, yaml, defaultNs, { keepBody }) {
    const objects = []
    yamlLoadAll(yaml, object => { if (object) objects.push(object) })
    // 仅 applyYaml(keepBody=true,/api/apply)空 yaml 抛错 → handler catch 回 422;
    // applyYamlPartial(工作台)空 yaml 不抛,回 { applied:[], failed:[], total:0 }。
    if (keepBody && !objects.length) throw new Error('YAML 中没有可应用的资源')
    const resources = [], applied = [], failed = []
    for (const object of objects) {
      const label = { kind: object?.kind, name: object?.metadata?.name }
      try {
        if (!object?.kind || !object?.metadata?.name) throw new Error('YAML 缺少 kind 或 metadata.name')
        const { group, version, resource } = await discoverResource(session, object)
        const ns = resolveApplyNamespace(object, resource, defaultNs)
        label.namespace = ns
        const prefix = group ? `/apis/${group}/${version}` : `/api/${version}`
        const namespacePart = ns !== undefined ? `/namespaces/${encodeURIComponent(ns)}` : ''
        const path = `${prefix}${namespacePart}/${resource.name}/${encodeURIComponent(object.metadata.name)}?fieldManager=aliangboard&force=true`
        const result = await requestKubernetes(session, path, {
          method: 'PATCH',
          headers: { 'content-type': 'application/apply-patch+yaml' },
          body: JSON.stringify(object),
        })
        if (keepBody) resources.push(result.body)
        applied.push(label)
      } catch (e) { failed.push({ ...label, error: e.message }) }
    }
    return keepBody ? { resources, applied, failed, total: objects.length } : { applied, failed, total: objects.length }
  }

  // /api/apply 用:逐资源 try/catch(多文档先建的不被后建失败连累),回 body。
  async function applyYaml(session, yaml, defaultNs) {
    return applyObjects(session, yaml, defaultNs, { keepBody: true })
  }
  // 工作台用(W5):同样逐资源 try/catch,只回 label 不要 body。
  async function applyYamlPartial(session, yaml, defaultNs) {
    return applyObjects(session, yaml, defaultNs, { keepBody: false })
  }

  // /api/apply 授权门(评审 R1)预检:每个 doc 走同一 discovery + resolveApplyNamespace,
  // 回每文档解析 ns(undefined=集群级 kind,null=不可发现——apply 时按原语义失败,门不拦)。
  // discovery 结果进 instance 缓存,紧随的 applyYaml 不重复上游调用。
  async function resolveApplyNamespaces(session, yaml, defaultNs) {
    const objects = []
    yamlLoadAll(yaml, object => { if (object) objects.push(object) })
    const resources = []
    for (const object of objects) {
      try { resources.push((await discoverResource(session, object)).resource) }
      catch { resources.push(null) } // 不可发现:applyYaml 会以原语义报错
    }
    return applyDocNamespaces(objects, defaultNs, (_o, i) => resources[i])
  }

  return { applyYaml, applyYamlPartial, resolveApplyNamespaces }
}
