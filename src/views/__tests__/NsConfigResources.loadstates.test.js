import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import { i18n } from '@/i18n'

// Secrets/ConfigMaps 列表「诚实化」(2026-12-13,issue#27 报告人附带反馈「Secrets 经常
// 加载不出来」诊断侧修):此前 loading/failed/empty 三态渲染成同一个空态卡片——失败
// 时刻无任何错误提示,用户只看到「该命名空间暂无 Secret」。修复:接入共享 AsyncState——
// loading 转圈、失败给错误文案+重试钮(重打 refetch);仅有数据且失败(重拉失败留旧值)
// 时保留表格并加错误横幅;空态只在查询成功且无数据时出现。

afterEach(() => { document.body.innerHTML = '' })

const refetch = vi.fn(async () => ({}))
// 每用例可变的查询状态:真 ref(useResourceList mock 的数据源;字面量 {value:} 是
// 挂载时快照,同实例内改不响应,测不了 loading→空态过渡)
const qdata = ref([]), qloading = ref(false), qisError = ref(false), qerror = ref(null)
vi.mock('@/composables/useK8sQuery', () => ({
  useResourceList: () => ({ data: qdata, isLoading: qloading, isError: qisError, error: qerror, refetch }),
}))
vi.mock('@tanstack/vue-query', () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }))
vi.mock('@/stores/cluster', () => ({
  useClusterStore: () => ({
    currentCluster: 'c1',
    setNamespace: vi.fn(),
    deleteConfigMap: vi.fn(),
    deleteSecret: vi.fn(),
    fetchConfigMaps: vi.fn(),
    fetchSecrets: vi.fn(),
  }),
}))
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { namespace: 'ns1' } }),
  useRouter: () => ({ push: vi.fn() }),
}))

import NsConfigMaps from '@/views/NsConfigMaps.vue'
import NsSecrets from '@/views/NsSecrets.vue'

const ccmStub = {
  props: ['modelValue', 'kind', 'namespace'],
  emits: ['update:modelValue', 'created'],
  template: '<div v-if="modelValue" />',
}

beforeEach(() => {
  qdata.value = []; qloading.value = false; qisError.value = false; qerror.value = null
  refetch.mockClear()
})

const secRow = { name: 's1', namespace: 'ns1', type: 'Opaque', keys: 1, data: { k: 'v' }, binaryKeys: [], labels: {}, annotations: {}, age: '1h' }
const cmRow = { name: 'c1', namespace: 'ns1', keys: 1, data: { k: 'v' }, labels: {}, annotations: {}, age: '1h' }

test('NsSecrets: loading 态显示加载提示,不再伪装成空态', async () => {
  qloading.value = true
  const w = mount(NsSecrets, { global: { plugins: [i18n], stubs: { CreateConfigResourceModal: ccmStub } } })
  expect(w.text()).toContain('加载中')
  expect(w.text()).not.toContain('该命名空间暂无 Secret')
})

test('NsSecrets: 失败且无数据 → 错误文案+重试钮,重试打 refetch', async () => {
  qisError.value = true
  qerror.value = new Error('upstream timeout')
  const w = mount(NsSecrets, { global: { plugins: [i18n], stubs: { CreateConfigResourceModal: ccmStub } } })
  expect(w.text()).toContain('upstream timeout')   // 上游错误原文透传(AsyncState errMsg 约定)
  const btn = w.findAll('button').find(b => b.text().includes('重试'))
  expect(btn, '错误态必须有重试按钮').toBeTruthy()
  await btn.trigger('click')
  expect(refetch).toHaveBeenCalledTimes(1)
})

test('NsSecrets: 有数据但重拉失败 → 表格保留(旧值可用)+错误横幅', async () => {
  qdata.value = [secRow]
  qisError.value = true
  qerror.value = new Error('upstream timeout')
  const w = mount(NsSecrets, { global: { plugins: [i18n], stubs: { CreateConfigResourceModal: ccmStub } } })
  expect(w.text()).toContain('s1')          // 旧数据不被错误态顶掉
  expect(w.text()).toContain('upstream timeout')   // 横幅透传本轮刷新失败原因
})

test('NsSecrets: 成功且无数据 → 原空态(查询成功才叫「暂无」)', async () => {
  const w = mount(NsSecrets, { global: { plugins: [i18n], stubs: { CreateConfigResourceModal: ccmStub } } })
  expect(w.text()).toContain('该命名空间暂无 Secret')
})

test('NsConfigMaps: 失败且无数据 → 错误文案+重试钮', async () => {
  qisError.value = true
  qerror.value = new Error('upstream timeout')
  const w = mount(NsConfigMaps, { global: { plugins: [i18n], stubs: { CreateConfigResourceModal: ccmStub } } })
  expect(w.text()).toContain('upstream timeout')
  const btn = w.findAll('button').find(b => b.text().includes('重试'))
  expect(btn, '错误态必须有重试按钮').toBeTruthy()
  await btn.trigger('click')
  expect(refetch).toHaveBeenCalledTimes(1)
  expect(w.text()).not.toContain('暂无 ConfigMap')
})

test('NsConfigMaps: loading 态不伪装成空态;成功无数据才显示「暂无」', async () => {
  qloading.value = true
  const w = mount(NsConfigMaps, { global: { plugins: [i18n], stubs: { CreateConfigResourceModal: ccmStub } } })
  expect(w.text()).toContain('加载中')
  expect(w.text()).not.toContain('暂无 ConfigMap')
  qloading.value = false
  await w.vm.$nextTick()
  // 同一实例切换到成功空态(loading→idle 的过渡不被 loading 卡死)
  expect(w.text()).toContain('暂无 ConfigMap')
})
