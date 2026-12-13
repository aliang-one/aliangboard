import { test } from 'node:test'
import assert from 'node:assert/strict'
import { slimListBody } from './k8s-slim.mjs'

const item = () => ({
  metadata: {
    name: 'nginx', namespace: 'default',
    managedFields: [{ manager: 'kubectl', fieldsV1: {} }],
    annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"big":"blob"}', 'app.kubernetes.io/name': 'nginx' },
  },
  spec: { replicas: 2 },
  status: { readyReplicas: 2 },
})

test('list body: 剥 managedFields 与 last-applied-configuration,保留 spec/status/其余注解', () => {
  const body = { metadata: { resourceVersion: '100' }, items: [item()] }
  const out = slimListBody(body)
  const m = out.items[0].metadata
  assert.equal(m.managedFields, undefined)
  assert.equal(m.annotations['kubectl.kubernetes.io/last-applied-configuration'], undefined)
  assert.equal(m.annotations['app.kubernetes.io/name'], 'nginx')
  assert.deepEqual(out.items[0].spec, { replicas: 2 })
  assert.deepEqual(out.items[0].status, { readyReplicas: 2 })
  assert.equal(out.metadata.resourceVersion, '100')  // RV 必须保留(watch 续接依赖)
})

test('非 list body(无 items/单对象)原样返回;annotations 缺失不炸', () => {
  const single = { metadata: { name: 'x', managedFields: [{}] }, spec: {} }
  assert.equal(slimListBody(single), single)
  assert.equal(slimListBody(null), null)
  const noAnn = slimListBody({ items: [{ metadata: { name: 'y' }, spec: {} }] })
  assert.equal(noAnn.items[0].metadata.name, 'y')
})

// === Secret 列表值掩码(2026-12-13 secrets 加载慢/超时侧修;对抗审查后重写为线上真形) ===
// secrets 全量列表是最重响应(limit=5000,TLS 证书/dockerconfigjson 动辄 MB 级)——
// 15s 上游超时窗内拉不完=「Secrets 经常加载不出来」。列表的全部消费方只用 name/type/
// 键名(键 chip/键搜索/env·卷挂载下拉,已逐一审计 12 处),值消费全走单对象 GET(不经
// 本路径,详情 reveal 不受影响)。值位掩码(长度+指纹,maskValue 单源)把字节砍到结构级。
// K8s 铁律(对抗审查活体证实,kubectl get --raw 裸线上字节):apiserver 剥 list ITEM 的
// TypeMeta——items 无 kind/apiVersion,只有信封有 kind:'SecretList'(kubernetes/
// kubernetes#98925;kubectl -o yaml/jsonpath 会客户端补 GVK,不可作证据)。掩码门必须
// 打在信封上;打在 item.kind 上对真实列表恒 false=死代码。
const secretItem = () => ({
  metadata: { name: 'app-tls', namespace: 'default', managedFields: [{}] },
  type: 'kubernetes.io/tls',
  data: { 'tls.crt': 'bm90LWFfcmVhbC1jZXJ0', 'tls.key': 'c2VjcmV0LWtleQ==' },
  binaryData: { 'keystore.p12': 'YmluYXJ5' },
})

test('SecretList 信封(线上真形:items 无 kind):data/binaryData 值→掩码,键与结构保留', () => {
  const body = { kind: 'SecretList', apiVersion: 'v1', metadata: { resourceVersion: '200' }, items: [secretItem()] }
  const out = slimListBody(body)
  const it = out.items[0]
  assert.deepEqual(Object.keys(it.data), ['tls.crt', 'tls.key'])          // 键全保留
  assert.deepEqual(Object.keys(it.binaryData), ['keystore.p12'])
  for (const v of [...Object.values(it.data), ...Object.values(it.binaryData)]) {
    assert.match(v, /^\*\*\* \(\d+ chars, #[0-9a-f]{8}\)$/)                // maskValue 形态
  }
  assert.equal(it.type, 'kubernetes.io/tls')
  assert.equal(it.kind, undefined)                                         // 不给 items 补 kind(线上本就无)
  assert.equal(it.metadata.managedFields, undefined)                       // 既有瘦身仍在
  assert.equal(it.metadata.name, 'app-tls')
  assert.equal(out.kind, 'SecretList')                                     // 信封原样
  assert.equal(out.metadata.resourceVersion, '200')                        // RV 保留(watch 续接依赖)
})

test('Secret 掩码幂等:已掩码值不再重算(重复瘦身无害)', () => {
  const body = { kind: 'SecretList', items: [secretItem()] }
  const once = slimListBody(body)
  const twice = slimListBody(once)
  assert.deepEqual(twice.items[0].data, once.items[0].data)
})

test('非 SecretList 信封(ConfigMapList/无 kind 信封)整列表不掩码', () => {
  const cmList = slimListBody({ kind: 'ConfigMapList', items: [{ metadata: { name: 'cm' }, data: { k: 'plain-cm' } }] })
  assert.equal(cmList.items[0].data.k, 'plain-cm')
  // 信封无 kind(异常代理剥了 TypeMeta)→ fail-open 不掩码:损失只是字节优化,绝不做错事
  const unknown = slimListBody({ items: [{ metadata: { name: 'x' }, type: 'Opaque', data: { k: 'plain' } }] })
  assert.equal(unknown.items[0].data.k, 'plain')
})
