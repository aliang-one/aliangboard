import { test, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// issue#26 侧修(2026-12-13):loadAvailableClusters 曾硬编码 status:'Healthy'/
// distribution:'Kubernetes',服务端行未来携带真实字段也会被前端覆盖。改为透传
// (服务端无值时才落默认)——前端不再单方面编造健康徽标。

const myClusters = vi.fn(async () => ({ clusters: [] }))
const k8s = vi.fn(async () => ({}))
const applyYaml = vi.fn(async () => ({ resources: [], applied: [], failed: [], total: 0 }))
vi.mock('@/api/client', () => ({
  api: { applyYaml, k8s },
  authApi: { myClusters, connectCluster: vi.fn(async () => ({})) },
  k8sStream: () => ({ abort() {} }),
  k8sChannel: () => ({ abort() {} }),
  portForwardApi: { create: vi.fn(), remove: vi.fn(), list: vi.fn(async () => ({ forwards: [] })) },
  getSavedClusters: () => [],
  addSavedCluster: () => {},
  removeSavedCluster: () => {},
  setActiveToken: () => {},
  activeApiServer: () => '',
  getSessionToken: () => '',
}))
vi.mock('@/queryClient', () => ({
  queryClient: { getQueryData: vi.fn(() => []), invalidateQueries: vi.fn(), setQueryData: vi.fn(), clear: vi.fn() },
}))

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
  myClusters.mockClear()
})
afterEach(() => {
  globalThis.localStorage = _ls
  globalThis.sessionStorage = _ss
})

const { useClusterStore } = await import('@/stores/cluster')

function getStore() {
  setActivePinia(createPinia())
  return useClusterStore()
}

test('loadAvailableClusters: 透传服务端 status/distribution,不硬编码覆盖', async () => {
  const store = getStore()
  myClusters.mockResolvedValueOnce({ clusters: [
    { id: 'c1', name: 'prod', apiServer: 'https://a:6443', version: 'v1.37.3', status: 'Degraded', distribution: 'k3s' },
  ] })
  await store.loadAvailableClusters()
  const row = store.clusterList[0]
  expect(row.status).toBe('Degraded')
  expect(row.distribution).toBe('k3s')
  expect(row.version).toBe('v1.37.3')
})

test('loadAvailableClusters: 服务端无 status/distribution 时落默认(现网 my-clusters 行)', async () => {
  const store = getStore()
  myClusters.mockResolvedValueOnce({ clusters: [
    { id: 'c2', name: 'dev', apiServer: 'https://b:6443', version: 'v1.30.1' },
  ] })
  await store.loadAvailableClusters()
  const row = store.clusterList[0]
  expect(row.status).toBe('Healthy')
  expect(row.distribution).toBe('Kubernetes')
})
