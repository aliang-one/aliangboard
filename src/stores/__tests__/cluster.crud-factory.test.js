import { test, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { load as yamlLoad } from 'js-yaml'

// === CRUD 工厂测试（全真实数据模型：纯远端 + Vue Query 缓存）===
// 断言：每类资源的 add/update/delete 调用正确的远端原语（api.applyYaml / api.k8s PATCH / api.k8s DELETE）
// + 传入正确的 path/YAML/patch body，并触发 invalidateQueries。
// 无 mock 模式假设（mock 已移除）。

// 桩 api/client：捕获 applyYaml (create/update) + k8s (patch/delete) 调用
const applyYaml = vi.fn(async () => ({ resources: [], applied: [], failed: [], total: 0 }))
const k8s = vi.fn(async () => ({}))
vi.mock('@/api/client', () => ({
  api: { applyYaml, k8s },
  k8sStream: () => ({ abort() {} }),
  portForwardApi: { create: vi.fn(), remove: vi.fn(), list: vi.fn(async () => ({ forwards: [] })) },
  getSavedClusters: () => [],
  addSavedCluster: () => {},
  removeSavedCluster: () => {},
  setActiveToken: () => {},
  activeApiServer: () => '',
  getSessionToken: () => '',
}))

// 桩 queryClient：getQueryData 返回样当前对象；invalidateQueries 记录调用
const getQueryData = vi.fn(() => [])
const invalidateQueries = vi.fn()
const setQueryData = vi.fn()
vi.mock('@/queryClient', () => ({
  queryClient: { getQueryData, invalidateQueries, setQueryData, clear: vi.fn() },
}))

// localStorage 垫片（store setup 顶层读 localStorage）
let _ls, _ss
beforeEach(() => {
  _ls = globalThis.localStorage
  _ss = globalThis.sessionStorage
  const mem = new Map()
  const shim = {
    getItem: k => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: k => mem.delete(k),
    clear: () => mem.clear(),
    key: i => [...mem.keys()][i] ?? null,
    get length() { return mem.size },
  }
  globalThis.localStorage = shim
  globalThis.sessionStorage = shim
  // mockReset(而非 mockClear):清调用记录**并**清实现/once 队列——mockClear 不清实现,
  // 掩码 fail-closed 测试的持久 mockRejectedValue 会泄漏到其后所有测试(2026-12-13 实证)
  applyYaml.mockReset().mockImplementation(async () => ({ resources: [], applied: [], failed: [], total: 0 }))
  k8s.mockReset().mockImplementation(async () => ({}))
  getQueryData.mockReset()
  invalidateQueries.mockClear()
  setQueryData.mockClear()
})
afterEach(() => {
  globalThis.localStorage = _ls
  globalThis.sessionStorage = _ss
})

// 延迟 import（确保 vi.mock 已注册）
const { useClusterStore } = await import('@/stores/cluster')
const { hpaPatchFn } = await import('@/stores/cluster')

// --- helpers ---
function getStore() {
  setActivePinia(createPinia())
  return useClusterStore()
}

// 让 fromCache 返回一个样当前对象
function stubCache(plural, item) {
  getQueryData.mockImplementation(key => {
    if (Array.isArray(key) && key[2] === plural) return [item]
    return []
  })
}

// ========================================================================
// hpaPatchFn 纯函数测试（不依赖架构）
// ========================================================================

test('hpaPatchFn: 仅含 minReplicas/maxReplicas/metrics，不 prune behavior', () => {
  const before = { minReplicas: 1, maxReplicas: 5, cpuTarget: 80, memoryTarget: 80 }
  const updates = { minReplicas: 2, maxReplicas: 10 }
  const patch = hpaPatchFn('my-hpa', 'default', updates, before)
  expect(patch.spec.minReplicas).toBe(2)
  expect(patch.spec.maxReplicas).toBe(10)
  expect(patch.spec.metrics).toHaveLength(2)
  expect(patch.spec.metrics[0].resource.name).toBe('cpu')
  expect(patch.spec.metrics[0].resource.target.averageUtilization).toBe(80) // fallback to before
  // 不含 behavior / scaleTargetRef（不会被 prune）
  expect(patch.spec.behavior).toBeUndefined()
  expect(patch.spec.scaleTargetRef).toBeUndefined()
})

test('hpaPatchFn: updates 覆盖 before 的值', () => {
  const before = { minReplicas: 1, maxReplicas: 5, cpuTarget: 80, memoryTarget: 80 }
  const updates = { cpuTarget: 60, memoryTarget: 70 }
  const patch = hpaPatchFn('h', 'ns', updates, before)
  expect(patch.spec.metrics[0].resource.target.averageUtilization).toBe(60)
  expect(patch.spec.metrics[1].resource.target.averageUtilization).toBe(70)
})

// ========================================================================
// ConfigMap: 标准路径（add → applyYaml, update → applyYaml, delete → k8s DELETE）
// ========================================================================

test('addConfigMap: 调用 applyYaml 生成 YAML + invalidate configmaps', async () => {
  const store = getStore()
  await store.addConfigMap({ name: 'my-cm', namespace: 'default', data: { key: 'val' } })
  expect(applyYaml).toHaveBeenCalledTimes(1)
  const yaml = applyYaml.mock.calls[0][0]
  expect(yaml).toContain('kind: ConfigMap')
  expect(yaml).toContain('"my-cm"')
  expect(invalidateQueries).toHaveBeenCalled()
})

test('updateConfigMap: 从缓存取当前对象 → applyYaml 全量更新 + invalidate', async () => {
  const store = getStore()
  stubCache('configmaps', { name: 'my-cm', namespace: 'default', data: { key: 'old' } })
  await store.updateConfigMap('my-cm', 'default', { data: { key: 'new' } })
  expect(getQueryData).toHaveBeenCalledWith(['cluster', expect.any(String), 'configmaps'])
  expect(applyYaml).toHaveBeenCalledTimes(1)
  const yaml = applyYaml.mock.calls[0][0]
  expect(yaml).toContain('kind: ConfigMap')
  expect(invalidateQueries).toHaveBeenCalled()
})

test('deleteConfigMap: 调用 k8s DELETE 正确 path + invalidate', async () => {
  const store = getStore()
  await store.deleteConfigMap('my-cm', 'default')
  expect(k8s).toHaveBeenCalledTimes(1)
  const [path, opts] = k8s.mock.calls[0]
  expect(path).toBe('/api/v1/namespaces/default/configmaps/my-cm')
  expect(opts.method).toBe('DELETE')
  expect(invalidateQueries).toHaveBeenCalled()
})

// ========================================================================
// Secret: beforeSave 编码 data（Critical 回归：编辑不丢 data）
// ========================================================================

test('addSecret: beforeSave 编码 data → YAML 含 stringData 明文（generateYAML 内部 decode）', async () => {
  const store = getStore()
  await store.addSecret({ name: 'my-sec', namespace: 'default', data: { password: 'plaintext' } })
  expect(applyYaml).toHaveBeenCalledTimes(1)
  const yaml = applyYaml.mock.calls[0][0]
  expect(yaml).toContain('kind: Secret')
  // generateYAML 内部 decodeBase64(beforeSave 编码后的值) → 还原为明文 stringData
  expect(yaml).toContain('password: plaintext')
})

test('updateSecret: beforeSave 对 updates.data 编码恰好一次 → stringData 是明文（issue#15 双重编码回归）', async () => {
  const store = getStore()
  // 缓存中的 data 已是编码态（真实场景：mapSecret 的输出）
  stubCache('secrets', { name: 'my-sec', namespace: 'default', data: { password: 'cGxhaW50ZXh0' } })
  await store.updateSecret('my-sec', 'default', { data: { password: 'newpass' } })
  expect(applyYaml).toHaveBeenCalledTimes(1)
  const yaml = applyYaml.mock.calls[0][0]
  expect(yaml).toContain('kind: Secret')
  // generateYAML secret 分支输出 stringData（非 data），证明走了 beforeSave → encodeSecretData → generateYAML decode 链路
  expect(yaml).toContain('stringData:')
  // 载荷必须是明文本身：apiserver 会再编码一次。'newpass' 被编码两次时此处会看到
  // 'bmV3cGFzcw=='（b64¹），集群里最终落 b64²，reveal/消费者拿到 b64¹ —— issue#15「保存后变加密值」
  expect(yaml).toContain('password: newpass')
})

test('updateSecret 仅改 labels/annotations: 缓存 data 不得被再编码 → stringData 仍是原明文', async () => {
  const store = getStore()
  stubCache('secrets', { name: 'my-sec', namespace: 'default', data: { password: 'cGxhaW50ZXh0' } })
  await store.updateSecret('my-sec', 'default', { annotations: { note: 'x' } })
  expect(applyYaml).toHaveBeenCalledTimes(1)
  const yaml = applyYaml.mock.calls[0][0]
  // 缓存 data（b64¹）被 yamlOf 再跑一次 beforeSave 时,这里会出现 'cGxhaW50ZXh0'（b64¹ 裸串）
  expect(yaml).toContain('password: plaintext')
  expect(yaml).toContain('note: x')
})

// ========================================================================
// Secret: 二进制(非 UTF-8)键 × 视图结构化编辑(2026-10-03 审计残留)
// NsSecretDetail.decodedData 用 decodeBase64,失败回退把仍是 b64 态的原串透传进 data;
// beforeSave 若无差别全量编码,b64² 恰是 ASCII → generateYAML 逐键路由误判「可解码」→
// stringData → apiserver 再编码 → 集群落 b64²(8f1af829 ② 只修了 labels-only 入参侧)。
// 不变式:值与集群现值相同 → 字节不动。
// ========================================================================

test('updateSecret 增键: 未触碰的二进制键原样留 data:, 不得二次编码', async () => {
  const store = getStore()
  const binB64 = btoa(String.fromCharCode(0xff, 0xfe, 0x01, 0x02)) // 非 UTF-8 → tryDecode 必失败
  stubCache('secrets', { name: 'my-sec', namespace: 'default', type: 'Opaque', data: { password: btoa('test123'), 'keystore.p12': binB64 } })
  // NsSecretDetail.addKey 的真实组合(NsSecretDetail.vue decodedData): 文本键解码为明文,
  // 二进制键 decodeBase64 失败回退原样透传 b64 + 用户新增文本键
  const data = { password: 'test123', 'keystore.p12': binB64, newkey: 'hello' }
  await store.updateSecret('my-sec', 'default', { data, keys: 3 })
  expect(applyYaml).toHaveBeenCalledTimes(1)
  const o = yamlLoad(applyYaml.mock.calls[0][0])
  // 文本键(含新增): 明文走 stringData, apiserver 编一次 → 集群单编码
  expect(o.stringData).toEqual({ password: 'test123', newkey: 'hello' })
  // 二进制键: 原样 b64 留 data:, apiserver 不再编码 → 集群值不变。
  // 双重编码时此处为 undefined(键被误路由进 stringData, 值是 b64¹ 串)
  expect(o.data).toEqual({ 'keystore.p12': binB64 })
})

test('updateSecret 删键: 未触碰的二进制键原样留 data:, 被删文本键消失', async () => {
  const store = getStore()
  const binB64 = btoa(String.fromCharCode(0xff, 0xfe, 0x01, 0x02))
  stubCache('secrets', { name: 'my-sec', namespace: 'default', type: 'Opaque', data: { password: btoa('test123'), 'keystore.p12': binB64 } })
  // NsSecretDetail.deleteKey 的真实组合: 删掉文本键 password, 二进制键原样透传
  await store.updateSecret('my-sec', 'default', { data: { 'keystore.p12': binB64 }, keys: 1 })
  const o = yamlLoad(applyYaml.mock.calls[0][0])
  expect(o.stringData).toEqual({}) // 无文本键 → 空块
  expect(o.data).toEqual({ 'keystore.p12': binB64 })
})

test('updateSecret: 新值敲成与集群编码值完全相同的串 → 视为未变更, 字节不动(编码态歧义裁决)', async () => {
  const store = getStore()
  stubCache('secrets', { name: 'my-sec', namespace: 'default', type: 'Opaque', data: { password: 'czNjcmV0' } }) // b64('s3cret')
  // 用户把新值敲成了当前编码值本身(例如从别处复制了 b64 串): 同值 ⇒ 集群字节不动
  await store.updateSecret('my-sec', 'default', { data: { password: 'czNjcmV0' }, keys: 1 })
  const o = yamlLoad(applyYaml.mock.calls[0][0])
  expect(o.stringData).toEqual({ password: 's3cret' }) // 原明文不变, 用户输入不生效(no-op)
  expect(o.data).toBeUndefined()
})

// ========================================================================
// issue#27(2026-12-13 活体证实):结构化编辑删除 labels/annotations/data 键 → merge-patch
// 显式 null。SSA(fieldManager=aliangboard&force=true)的「省略即剪除」只作用于本工具独家
// 拥有的字段——外部工具(kubectl/helm/installer)创建对象的键被省略 = 静默 no-op(force
// 不能替不在 apply 意图里的键主张所有权),前端却 toast「保存成功」。merge-patch 的显式
// null 与所有权无关必删。键级 diff 与值编码态无关(secrets data b64 照比);
// 删键 patch 失败 = 中止不 SSA(主意图未成,不提交其余改动)。
// ========================================================================

test('updateConfigMap 删 label 键: 先 merge-patch 显式 null,再 SSA(清单不含被删键)', async () => {
  const store = getStore()
  stubCache('configmaps', { name: 'my-cm', namespace: 'default', labels: { app: 'x', gone: 'y' }, data: { k: 'v' } })
  await store.updateConfigMap('my-cm', 'default', { labels: { app: 'x' } })
  // ① 删键 merge-patch(所有权无关必删)
  expect(k8s).toHaveBeenCalledTimes(1)
  const [path, opts] = k8s.mock.calls[0]
  expect(path).toBe('/api/v1/namespaces/default/configmaps/my-cm')
  expect(opts.method).toBe('PATCH')
  expect(opts.headers['content-type']).toBe('application/merge-patch+json')
  expect(JSON.parse(opts.body)).toEqual({ metadata: { labels: { gone: null } } })
  // ② SSA 跟上(其余字段照常 apply,清单不含 gone)
  expect(applyYaml).toHaveBeenCalledTimes(1)
  expect(applyYaml.mock.calls[0][0]).toContain('app: x')
  expect(applyYaml.mock.calls[0][0]).not.toContain('gone')
  expect(invalidateQueries).toHaveBeenCalled()
})

test('updateConfigMap 同次删 annotation+data 键: 一个 merge-patch 携带两类 null', async () => {
  const store = getStore()
  stubCache('configmaps', { name: 'my-cm', namespace: 'default', annotations: { keep: 'a', gone2: 'b' }, data: { k1: 'v1', k2: 'v2' } })
  await store.updateConfigMap('my-cm', 'default', { annotations: { keep: 'a' }, data: { k1: 'v1' } })
  expect(k8s).toHaveBeenCalledTimes(1)
  expect(JSON.parse(k8s.mock.calls[0][1].body)).toEqual({
    metadata: { annotations: { gone2: null } },
    data: { k2: null },
  })
})

test('updateSecret 删 data 键: merge-patch data null(键级 diff 与 b64 编码态无关)', async () => {
  const store = getStore()
  stubCache('secrets', { name: 'my-sec', namespace: 'default', data: { password: 'cGxhaW50ZXh0', gone: 'Z29uZQ==' } })
  await store.updateSecret('my-sec', 'default', { data: { password: 'newpass' } })
  expect(k8s).toHaveBeenCalledTimes(1)
  expect(JSON.parse(k8s.mock.calls[0][1].body)).toEqual({ data: { gone: null } })
  // SSA 仍走原链路(stringData 明文,issue#15 单编码不变式不受影响)
  expect(applyYaml).toHaveBeenCalledTimes(1)
  expect(applyYaml.mock.calls[0][0]).toContain('password: newpass')
})

test('updateConfigMap 纯新增/改值(无键被删): 不发 merge-patch,直呼 SSA', async () => {
  const store = getStore()
  stubCache('configmaps', { name: 'my-cm', namespace: 'default', data: { k: 'old' } })
  await store.updateConfigMap('my-cm', 'default', { data: { k: 'new', added: 'x' } })
  expect(k8s).not.toHaveBeenCalled()
  expect(applyYaml).toHaveBeenCalledTimes(1)
})

test('updateConfigMap updates 带无中生有的 labels(缓存无 labels): 视为纯新增,不 patch', async () => {
  const store = getStore()
  stubCache('configmaps', { name: 'my-cm', namespace: 'default', data: { k: 'v' } })
  await store.updateConfigMap('my-cm', 'default', { labels: { fresh: '1' } })
  expect(k8s).not.toHaveBeenCalled()
  expect(applyYaml).toHaveBeenCalledTimes(1)
})

test('updateConfigMap 删键 patch 失败: 中止不 SSA,返回 {ok:false}', async () => {
  const store = getStore()
  stubCache('configmaps', { name: 'my-cm', namespace: 'default', labels: { gone: 'y' } })
  k8s.mockRejectedValueOnce(new Error('RBAC denied'))
  const r = await store.updateConfigMap('my-cm', 'default', { labels: {} })
  expect(r.ok).toBe(false)
  expect(applyYaml).not.toHaveBeenCalled()
  expect(invalidateQueries).toHaveBeenCalled()
})

// ========================================================================
// HPA: patchFn 路径（remotePatch → k8s PATCH 定向 patch body）
// ========================================================================

test('updateHPA: patchFn 生成定向 patch → k8s PATCH + invalidate hpas', async () => {
  const store = getStore()
  stubCache('hpas', { name: 'my-hpa', namespace: 'default', minReplicas: 1, maxReplicas: 5, cpuTarget: 80, memoryTarget: 80 })
  await store.updateHPA('my-hpa', 'default', { minReplicas: 2 })
  expect(k8s).toHaveBeenCalledTimes(1)
  const [path, opts] = k8s.mock.calls[0]
  expect(path).toBe('/apis/autoscaling/v2/namespaces/default/horizontalpodautoscalers/my-hpa')
  expect(opts.method).toBe('PATCH')
  const body = JSON.parse(opts.body)
  expect(body.spec.minReplicas).toBe(2)
  expect(body.spec.maxReplicas).toBe(5) // from cache before
  expect(body.spec.behavior).toBeUndefined()
  expect(body.spec.metrics[0].resource.target.averageUtilization).toBe(80) // from cache before
  expect(invalidateQueries).toHaveBeenCalled()
})

// ========================================================================
// Service: sideEffects（namespace.services 计数）
// ========================================================================

test('addService: sideEffects.onAdd 不抛（namespaceList 为空时安全）', async () => {
  const store = getStore()
  await store.addService({ name: 'my-svc', namespace: 'default', type: 'ClusterIP' })
  expect(applyYaml).toHaveBeenCalledTimes(1)
  expect(invalidateQueries).toHaveBeenCalled()
})

test('deleteService: k8s DELETE 正确 path + invalidate services', async () => {
  const store = getStore()
  await store.deleteService('my-svc', 'default')
  expect(k8s).toHaveBeenCalledTimes(1)
  const [path, opts] = k8s.mock.calls[0]
  expect(path).toBe('/api/v1/namespaces/default/services/my-svc')
  expect(opts.method).toBe('DELETE')
})

// ========================================================================
// PDB: genExtra 路径（generateExtraYAML）
// ========================================================================

test('addPDB: 使用 generateExtraYAML（非 generateYAML）', async () => {
  const store = getStore()
  await store.addPDB({ name: 'my-pdb', namespace: 'default', minAvailable: 2 })
  expect(applyYaml).toHaveBeenCalledTimes(1)
  const yaml = applyYaml.mock.calls[0][0]
  expect(yaml).toContain('kind: PodDisruptionBudget')
})

// ========================================================================
// Ingress: 工厂 add/update/delete + updateIngressRules 手写
// ========================================================================

test('addIngress: applyYaml 生成 Ingress YAML', async () => {
  const store = getStore()
  await store.addIngress({ name: 'my-ing', namespace: 'default' })
  expect(applyYaml).toHaveBeenCalledTimes(1)
  expect(applyYaml.mock.calls[0][0]).toContain('kind: Ingress')
})

// ========================================================================
// 集群级资源（namespaced:false）路径
// ========================================================================

test('addIngressClass: applyYaml → deleteIngressClass k8s DELETE 无 ns path', async () => {
  const store = getStore()
  await store.addIngressClass({ name: 'nginx' })
  expect(applyYaml).toHaveBeenCalledTimes(1)
  await store.deleteIngressClass('nginx')
  expect(k8s).toHaveBeenCalledTimes(1)
  expect(k8s.mock.calls[0][0]).toBe('/apis/networking.k8s.io/v1/ingressclasses/nginx')
  expect(k8s.mock.calls[0][1].method).toBe('DELETE')
})

test('deletePriorityClass: k8s DELETE 集群级 path', async () => {
  const store = getStore()
  await store.deletePriorityClass('high')
  expect(k8s).toHaveBeenCalledTimes(1)
  expect(k8s.mock.calls[0][0]).toBe('/apis/scheduling.k8s.io/v1/priorityclasses/high')
})

test('deleteClusterRoleBinding: k8s DELETE 集群级 path', async () => {
  const store = getStore()
  await store.deleteClusterRoleBinding('my-crb')
  expect(k8s).toHaveBeenCalledTimes(1)
  expect(k8s.mock.calls[0][0]).toBe('/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/my-crb')
})

// ========================================================================
// 边界：update 缓存未命中 → fetch-first GET 兜底 → applyYaml 被调用
// ========================================================================

test('updateConfigMap 缓存未命中: fetch-first GET 兜底后 applyYaml 被调用', async () => {
  const store = getStore()
  // getQueryData 返回空数组 → fromCache 找不到 → 走 fetchConfigMap GET
  getQueryData.mockImplementation(() => [])
  // {ok} 契约(2026-08-17):update 失败吞异常但返回 {ok:false},调用方据此决定后续
  await expect(store.updateConfigMap('missing', 'default', { data: {} })).resolves.toEqual({ ok: true })
  expect(applyYaml).toHaveBeenCalledTimes(1)
  expect(invalidateQueries).toHaveBeenCalled()
})

// ========================================================================
// Secret 网关列表掩码行 → update 必须 fetch-first(2026-12-13 对抗审查 P0)
// ========================================================================
// gateway slimListBody 对 SecretList 信封值位掩码后,列表缓存行 data 值='*** (N chars,
// #fp)'(键保留)。掩码行直接进 update 合并:labels/annotations 编辑携掩码 data 被 apiserver
// 拒(掩码串非合法 b64 → 响亮失败,且 issue#27 删键 merge-patch 已先成功=状态分裂);
// 二进制键 b64² 静默腐坏。守卫:掩码形态视同缓存未命中 → fetch 单对象 GET 取真值;
// fetch 也失败则 fail-closed 拒绝编辑(宁可不写,不写垃圾)。

const TEXT_B64 = Buffer.from('hello', 'utf8').toString('base64')                        // aGVsbG8=
const BINARY_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64')             // 非法 UTF-8,tryDecodeBase64 必败

test('updateSecret: 掩码列表缓存行视同未命中 → fetch 真值合并(无掩码串/二进制键字节不动)', async () => {
  const store = getStore()
  stubCache('secrets', {
    name: 'my-sec', namespace: 'default', type: 'Opaque', keys: 2, binaryKeys: ['blob'],
    data: { password: '*** (5 chars, #abcd1234)', blob: '*** (4 chars, #1234abcd)' },
    labels: {}, annotations: {}, age: '1d',
  })
  // fetchSecret → api.k8s GET 单对象(不经列表瘦身,真值);mapSecret 原样透传 data b64
  k8s.mockImplementation(async path => {
    if (path === '/api/v1/namespaces/default/secrets/my-sec') {
      return { kind: 'Secret', apiVersion: 'v1', metadata: { name: 'my-sec', namespace: 'default' }, type: 'Opaque', data: { password: TEXT_B64, blob: BINARY_B64 } }
    }
    return {}
  })
  // 视图(NsSecretDetail.saveEdit)全量回传:文本键解码明文,二进制键 b64 原样透传
  await store.updateSecret('my-sec', 'default', { data: { password: 'hello', blob: BINARY_B64 } })

  expect(k8s).toHaveBeenCalledWith('/api/v1/namespaces/default/secrets/my-sec')
  const yaml = applyYaml.mock.calls[0][0]
  expect(yaml).not.toContain('***')                    // 掩码串绝不进清单
  const doc = yamlLoad(yaml)
  // 生成器把可解码值路由 stringData(明文态)/不可解码留 data(b64 态);模拟 apiserver
  // 落库(stringData→编码进 data)后逐键比对:
  const landed = Object.fromEntries(Object.entries(doc.stringData || {}).map(([k, v]) => [k, Buffer.from(v, 'utf8').toString('base64')]))
  expect(landed.password).toBe(TEXT_B64)               // 文本键落库字节 = 集群现值
  expect(doc.data.blob).toBe(BINARY_B64)               // base 命中等值 → 字节保持,无 b64²
  expect(doc.stringData?.blob).toBeUndefined()         // b64² 通路被断
})

test('updateSecret: 掩码缓存 + labels-only 编辑 → merged 携真值 data(apiserver 不会 422)', async () => {
  const store = getStore()
  stubCache('secrets', {
    name: 'my-sec', namespace: 'default', type: 'Opaque', keys: 1, binaryKeys: [],
    data: { password: '*** (10 chars, #abcd1234)' },
    labels: { app: 'x' }, annotations: {}, age: '1d',
  })
  k8s.mockImplementation(async path => {
    if (path === '/api/v1/namespaces/default/secrets/my-sec') {
      return { kind: 'Secret', apiVersion: 'v1', metadata: { name: 'my-sec', namespace: 'default', labels: { app: 'x' } }, type: 'Opaque', data: { password: TEXT_B64 } }
    }
    return {}
  })
  await store.updateSecret('my-sec', 'default', { labels: { app: 'x', tier: 'y' } })
  const yaml = applyYaml.mock.calls[0][0]
  expect(yaml).not.toContain('***')
  const doc = yamlLoad(yaml)
  expect(doc.metadata.labels).toEqual({ app: 'x', tier: 'y' })
  // data 走真值(可解码 → stringData 明文态,落库即原字节),不再是非法 b64 的掩码串
  expect(doc.stringData?.password ?? doc.data?.password).toBeTruthy()
})

test('updateSecret: 掩码缓存且 fetch 失败 → fail-closed {ok:false},不发 SSA', async () => {
  const store = getStore()
  stubCache('secrets', {
    name: 'my-sec', namespace: 'default', type: 'Opaque', keys: 1, binaryKeys: [],
    data: { password: '*** (10 chars, #abcd1234)' },
    labels: {}, annotations: {}, age: '1d',
  })
  k8s.mockRejectedValue(new Error('upstream timeout'))
  const r = await store.updateSecret('my-sec', 'default', { labels: { a: 'b' } })
  expect(r.ok).toBe(false)
  expect(applyYaml).not.toHaveBeenCalled()
})

// ========================================================================
// 验证所有工厂产品都在 store return 中（接线完整性）
// ========================================================================

test('store 暴露全部 17 资源的 add/update/delete', () => {
  const store = getStore()
  const resources = [
    'ConfigMap', 'Secret', 'PVC', 'Service', 'NetworkPolicy', 'HPA',
    'ResourceQuota', 'LimitRange', 'ServiceAccount', 'RoleBinding',
    'PDB', 'Ingress', 'IngressClass', 'RuntimeClass', 'PriorityClass',
    'ClusterRoleBinding',
  ]
  for (const res of resources) {
    expect(typeof store[`add${res}`], `add${res} 应为函数`).toBe('function')
    expect(typeof store[`update${res}`], `update${res} 应为函数`).toBe('function')
    expect(typeof store[`delete${res}`], `delete${res} 应为函数`).toBe('function')
  }
})

// ========================================================================
// issue#27 同族·spec 级删键/删项(2026-12-13 全局审计裁决「全修 4 个」):
//   · spec 内 map 字段(Service selector / NP podSelector / Quota hard)删键同被
//     SSA 所有权剪除 → merge-patch 显式 null(与 metadata 同构);
//   · spec 内关联列表字段(Service ports mergeKey=port / SA imagePullSecrets
//     mergeKey=name)删项被省略 = 静默存活 → merge-patch 数组**整体替换**
//     (RFC7386 数组不合并、与所有权无关)。mergeKey 仅用于**检测**被删项。
// 描述符声明在 RESOURCE_SPECS(specMaps / specArrays);删项 patch 失败同 metadata
// 同款:中止不 SSA(主意图未成,不提交其余改动)。
// ========================================================================

test('updateService 删 port 项: merge-patch spec.ports 全量替换,再 SSA', async () => {
  const store = getStore()
  const http = { name: 'http', port: 80, targetPort: 8080, protocol: 'TCP', nodePort: null, appProtocol: '' }
  const metrics = { name: 'metrics', port: 9090, targetPort: 9090, protocol: 'TCP', nodePort: null, appProtocol: '' }
  stubCache('services', { name: 'my-svc', namespace: 'default', type: 'ClusterIP', selector: { app: 'x' }, portList: [http, metrics] })
  await store.updateService('my-svc', 'default', { selector: { app: 'x' }, portList: [http] })
  expect(k8s).toHaveBeenCalledTimes(1)
  const [path, opts] = k8s.mock.calls[0]
  expect(path).toBe('/api/v1/namespaces/default/services/my-svc')
  expect(opts.method).toBe('PATCH')
  expect(opts.headers['content-type']).toBe('application/merge-patch+json')
  expect(JSON.parse(opts.body)).toEqual({ spec: { ports: [http] } })
  // SSA 照常跟上,清单同样只剩一个端口
  expect(applyYaml).toHaveBeenCalledTimes(1)
  expect(yamlLoad(applyYaml.mock.calls[0][0]).spec.ports).toHaveLength(1)
})

test('updateService 删 selector 键: merge-patch spec.selector 显式 null', async () => {
  const store = getStore()
  const http = { name: 'http', port: 80, targetPort: 8080, protocol: 'TCP', nodePort: null, appProtocol: '' }
  stubCache('services', { name: 'my-svc', namespace: 'default', type: 'ClusterIP', selector: { app: 'x', tier: 'y' }, portList: [http] })
  await store.updateService('my-svc', 'default', { selector: { app: 'x' }, portList: [http] })
  expect(k8s).toHaveBeenCalledTimes(1)
  expect(JSON.parse(k8s.mock.calls[0][1].body)).toEqual({ spec: { selector: { tier: null } } })
  expect(applyYaml).toHaveBeenCalledTimes(1)
})

test('updateService 端口无增删(纯改值): 不发 merge-patch,直呼 SSA', async () => {
  const store = getStore()
  const http = { name: 'http', port: 80, targetPort: 9090, protocol: 'TCP', nodePort: null, appProtocol: '' }
  stubCache('services', { name: 'my-svc', namespace: 'default', type: 'ClusterIP', selector: { app: 'x' }, portList: [{ ...http, targetPort: 8080 }] })
  await store.updateService('my-svc', 'default', { selector: { app: 'x' }, portList: [http] })
  expect(k8s).not.toHaveBeenCalled()
  expect(applyYaml).toHaveBeenCalledTimes(1)
})

test('updateNetworkPolicy 删 podSelector 键: merge-patch spec.podSelector.matchLabels null', async () => {
  const store = getStore()
  stubCache('networkpolicies', { name: 'np1', namespace: 'default', podSelector: { app: 'x', gone: 'y' }, policyTypes: ['Ingress'] })
  await store.updateNetworkPolicy('np1', 'default', { podSelector: { app: 'x' } })
  expect(k8s).toHaveBeenCalledTimes(1)
  const [path, opts] = k8s.mock.calls[0]
  expect(path).toBe('/apis/networking.k8s.io/v1/namespaces/default/networkpolicies/np1')
  expect(JSON.parse(opts.body)).toEqual({ spec: { podSelector: { matchLabels: { gone: null } } } })
  expect(applyYaml).toHaveBeenCalledTimes(1)
})

test('updateResourceQuota 删 hard 键: merge-patch spec.hard 显式 null', async () => {
  const store = getStore()
  stubCache('resourcequotas', { name: 'rq1', namespace: 'default', hard: { 'limits.cpu': '20', 'requests.memory': '1Gi' }, used: {} })
  await store.updateResourceQuota('rq1', 'default', { hard: { 'limits.cpu': '20' } })
  expect(k8s).toHaveBeenCalledTimes(1)
  expect(JSON.parse(k8s.mock.calls[0][1].body)).toEqual({ spec: { hard: { 'requests.memory': null } } })
  expect(applyYaml).toHaveBeenCalledTimes(1)
})

test('updateServiceAccount 删 imagePullSecrets 项: merge-patch 数组整体替换', async () => {
  const store = getStore()
  stubCache('serviceaccounts', { name: 'my-sa', namespace: 'default', automountServiceAccountToken: true, imagePullSecrets: [{ name: 'reg-a' }, { name: 'reg-b' }] })
  await store.updateServiceAccount('my-sa', 'default', { automountServiceAccountToken: true, imagePullSecrets: [{ name: 'reg-a' }] })
  expect(k8s).toHaveBeenCalledTimes(1)
  const [path, opts] = k8s.mock.calls[0]
  expect(path).toBe('/api/v1/namespaces/default/serviceaccounts/my-sa')
  expect(opts.method).toBe('PATCH')
  expect(JSON.parse(opts.body)).toEqual({ spec: { imagePullSecrets: [{ name: 'reg-a' }] } })
  expect(applyYaml).toHaveBeenCalledTimes(1)
})

test('updateServiceAccount 删项 patch 失败: 中止不 SSA,返回 {ok:false}', async () => {
  const store = getStore()
  stubCache('serviceaccounts', { name: 'my-sa', namespace: 'default', automountServiceAccountToken: true, imagePullSecrets: [{ name: 'reg-a' }, { name: 'reg-b' }] })
  k8s.mockRejectedValueOnce(new Error('RBAC denied'))
  const r = await store.updateServiceAccount('my-sa', 'default', { automountServiceAccountToken: true, imagePullSecrets: [{ name: 'reg-a' }] })
  expect(r.ok).toBe(false)
  expect(applyYaml).not.toHaveBeenCalled()
  expect(invalidateQueries).toHaveBeenCalled()
})
