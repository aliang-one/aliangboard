import { test, expect, beforeAll, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { load as yamlLoad } from 'js-yaml'

// ServiceAccount 生成器曾为桩(只吐 metadata):automountServiceAccountToken /
// imagePullSecrets 编辑后整字段静默蒸发(SSE apply 省略=外部工具拥有的字段原样存活,
// 本工具创建的则被剪)。无损不变式:编辑器有什么,生成器必须吐什么。
// 同批:mapServiceAccount 须携带两字段——详情页编辑框与「已启用」徽标靠它回显,
// 缺字段 = automount 恒显示 true(与实际值无关)。

vi.mock('@/api/client', () => ({
  api: { applyYaml: vi.fn(), k8s: vi.fn() },
  k8sStream: vi.fn(),
  portForwardApi: {},
  getSavedClusters: vi.fn(() => []),
  addSavedCluster: vi.fn(),
  removeSavedCluster: vi.fn(),
  setActiveToken: vi.fn(),
  activeApiServer: vi.fn(() => ''),
  getSessionToken: vi.fn(),
}))
vi.mock('@/composables/useToast', () => ({ notify: vi.fn() }))

import { useClusterStore } from '@/stores/cluster'
import { mapServiceAccount } from '@/composables/useResourceMappers'

let store
beforeAll(() => {
  setActivePinia(createPinia())
  store = useClusterStore()
})

test('SA 生成器: automount=false 显式输出(false 是有意义值,省略=回退默认 true)', () => {
  const y = store.generateYAML('serviceaccount', {
    name: 'my-sa', namespace: 'demo', automountServiceAccountToken: false,
  })
  const o = yamlLoad(y)
  expect(o.spec.automountServiceAccountToken).toBe(false)
})

test('SA 生成器: imagePullSecrets 逐项输出 name', () => {
  const y = store.generateYAML('serviceaccount', {
    name: 'my-sa', namespace: 'demo', imagePullSecrets: [{ name: 'reg-a' }, { name: 'reg-b' }],
  })
  const o = yamlLoad(y)
  expect(o.spec.imagePullSecrets).toEqual([{ name: 'reg-a' }, { name: 'reg-b' }])
})

test('SA 生成器: 无字段纯净 SA 只吐 metadata(向后兼容)', () => {
  const y = store.generateYAML('serviceaccount', { name: 'plain', namespace: 'demo' })
  const o = yamlLoad(y)
  expect(o.kind).toBe('ServiceAccount')
  expect(o.spec).toBeUndefined()
})

test('mapServiceAccount 携带 automountServiceAccountToken + imagePullSecrets(编辑框回显源)', () => {
  const row = mapServiceAccount({
    metadata: { name: 'sa1', namespace: 'ns1', creationTimestamp: '2026-01-01T00:00:00Z' },
    spec: { automountServiceAccountToken: false, imagePullSecrets: [{ name: 'regcred' }] },
  })
  expect(row.automountServiceAccountToken).toBe(false)
  expect(row.imagePullSecrets).toEqual([{ name: 'regcred' }])
})
