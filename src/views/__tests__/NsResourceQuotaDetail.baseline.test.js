import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'

// 回归(2026-12-13 同族审计):handleEdit 曾从 6 个固定字段重建 hard——
// ① 外部工具创建的 quota 键(count/deployments.apps 等)不在字段名单里,任何一次
//   保存都会把它们丢出提交载荷 → store 级 diff 视为「被删」→ merge-patch null 真删掉;
// ② 清空某输入框 = 键静默省略(删键本意正确,但必须只删那一个键,保全其余)。
// 修法:基线 {...rq.hard} 起底,已知键有值则覆盖、清空则删键,未知键原样保全。

const updateSpy = vi.fn()
vi.mock('@/composables/useK8sQuery', () => ({
  useResourceDetail: () => ({ data: ref({ name: 'rq1', namespace: 'anydoor', hard: { 'limits.cpu': '20', 'count/deployments.apps': '10', pods: '50' }, used: {} }) }),
}))
vi.mock('@/composables/useLiveYaml', () => ({ useLiveYaml: () => ({ yaml: ref('') }) }))
vi.mock('@/composables/useResourceApply', () => ({ useResourceApply: () => ({ applyYaml: vi.fn() }) }))
vi.mock('@/stores/cluster', () => ({
  useClusterStore: () => ({
    currentCluster: 'c', setNamespace: vi.fn(),
    fetchResourceQuota: vi.fn(), getResourceQuotaByName: () => null,
    updateResourceQuota: updateSpy,
  }),
}))
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { namespace: 'anydoor', name: 'rq1' } }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (k) => k }) }))

import NsResourceQuotaDetail from '../NsResourceQuotaDetail.vue'

const ModalStub = { name: 'Modal', template: '<div><slot/><slot name="actions"/></div>' }

function mountView() {
  return mount(NsResourceQuotaDetail, {
    global: { mocks: { $t: (k) => k }, stubs: { Modal: ModalStub, Breadcrumbs: true, YamlEditor: true, ProgressBar: true } },
  })
}
const flush = (ms = 60) => new Promise(r => setTimeout(r, ms))

async function openAndSave(w, { cpu }) {
  const editBtn = w.findAll('button').find(b => b.text().includes('common.edit'))
  await editBtn.trigger('click')
  const cpuInput = w.find('input[placeholder="20000"]')
  await cpuInput.setValue(cpu)
  const saveBtn = w.findAll('button').find(b => b.text().includes('common.saveChanges'))
  await saveBtn.trigger('click')
}

describe('NsResourceQuotaDetail hard 基线保全', () => {
  it('保存时保全外部工具创建的未知键(count/deployments.apps)', async () => {
    const w = mountView()
    await flush()
    updateSpy.mockClear()
    await openAndSave(w, { cpu: '30000' })
    expect(updateSpy).toHaveBeenCalledTimes(1)
    const hard = updateSpy.mock.calls.at(-1)[2].hard
    expect(hard['limits.cpu']).toBe('30000m')
    expect(hard['count/deployments.apps']).toBe('10')
    expect(hard.pods).toBe('50')
  })

  it('清空已知键输入框: 该键从提交载荷消失,其余键保全', async () => {
    const w = mountView()
    await flush()
    updateSpy.mockClear()
    await openAndSave(w, { cpu: '' })
    expect(updateSpy).toHaveBeenCalledTimes(1)
    const hard = updateSpy.mock.calls.at(-1)[2].hard
    expect('limits.cpu' in hard).toBe(false)
    expect(hard['count/deployments.apps']).toBe('10')
    expect(hard.pods).toBe('50')
  })
})
