// K8s list 响应瘦身:剥 metadata.managedFields 与 last-applied-configuration 注解;
// Secret 列表项值位掩码(data/binaryData 值→「长度+sha1 指纹」,maskValue 单源幂等)。
// managedFields/last-applied 对前端均为纯冗余(所有消费方都在删 managedFields;
// last-applied 无读取方),大集群下可占 list 响应字节的数倍。Secret 值掩码(2026-12-13
// secrets 加载慢/超时侧修):secrets 全量列表是最重响应(limit=5000,TLS 证书/
// dockerconfigjson 动辄 MB 级),15s 上游超时窗内拉不完=「Secrets 经常加载不出来」;
// 列表消费方只用 name/type/键名(键 chip/键搜索/env·卷挂载下拉,12 处逐一审计),
// 值消费全走单对象 GET(不经本路径,详情 reveal 不受影响)。仅用于非流式 list 响应;
// watch 流保持字节级透传。
import { maskValue } from './secret-mask.mjs'

export function slimListBody(body) {
  if (!body || !Array.isArray(body.items)) return body
  // Secret 掩码门打在信封(2026-12-13 对抗审查活体证实):apiserver 剥 list ITEM 的
  // TypeMeta——items 无 kind/apiVersion,只有信封有 kind:'SecretList'(kubernetes/
  // kubernetes#98925;kubectl -o yaml/jsonpath 会客户端补 GVK,不可作证据)。item.kind 门
  // 对真实列表恒 false=死代码。信封无 kind(异常代理)→ 不掩码 fail-open:损失只是
  // 字节优化,绝不做错事。
  const maskData = body.kind === 'SecretList'
  for (const it of body.items) {
    if (maskData) {
      // 值位掩码(mutate 响应缓冲,与下方 delete 同风格):键保留、值→掩码。
      // maskValue 幂等(MASK_PATTERN 短路),重复瘦身无害。
      for (const field of ['data', 'binaryData']) {
        const src = it[field]
        if (src && typeof src === 'object' && !Array.isArray(src)) {
          it[field] = Object.fromEntries(Object.entries(src).map(([k, v]) => [k, maskValue(v)]))
        }
      }
    }
    const m = it?.metadata
    if (!m) continue
    if (m.managedFields) delete m.managedFields
    if (m.annotations && 'kubectl.kubernetes.io/last-applied-configuration' in m.annotations) {
      delete m.annotations['kubectl.kubernetes.io/last-applied-configuration']
    }
  }
  return body
}
