// cluster store · CRUD 域(Plan 5 拆分,2026-08-28):remote* 远端变更 helper(SSA apply→invalidate 语义)、
// makeCrud 工厂 + RESOURCE_SPECS 16 资源、Ingress 规则定点 PATCH、PV/SC 手写 CRUD、
// workload 删/改(getWorkloadForEdit=fetch-first 不变式的实现点)。自 cluster.js 逐字搬迁;
// 依赖显式注入(2026-08-09 mapper 抽取白屏事故教训),store 公开名不变。
// hpaPatchFn 在此模块级导出(cluster.js 再导出,既有单测 cluster.crud-factory.test.js 消费路径不变)。
import { api } from '@/api/client'
import { i18n } from '@/i18n'
import { notify } from '@/composables/useToast'
import { buildIngressRulesPatch } from '@/composables/useIngressRules'
import { buildPVPatch, buildStorageClassPatch } from '@/composables/useStoragePatch'
import { buildIngressClassPatch } from '@/composables/useClassPatch'
import { queryClient } from '@/queryClient'
import { encodeSecretData } from '@/composables/useResourceMappers'
import { invalidateResource } from './invalidate'
import { fetchConfigMap, fetchSecret, fetchService, fetchIngress, fetchIngressClass, fetchNetworkPolicy, fetchPDB, fetchLimitRange, fetchResourceQuota, fetchHPA, fetchPV, fetchPVC, fetchStorageClass, fetchRoleBinding, fetchRuntimeClass, fetchPriorityClass, fetchClusterRoleBinding, fetchServiceAccount, fetchIngressClasses, fetchStorageClasses, fetchPriorityClasses } from '@/composables/useFetchers'
import { WORKLOAD_API, WORKLOAD_PROBE_ORDER } from '@/logic/workloadMeta'

// HPA 定点 patch(strategic-merge):仅更新可编辑字段(minReplicas/maxReplicas/metrics),
// 保留 spec.behavior / scaleTargetRef 等其余字段 —— 避免全量 SSA prune。
export const hpaPatchFn = (name, ns, updates, before) => ({ spec: {
  minReplicas: updates.minReplicas ?? before.minReplicas,
  maxReplicas: updates.maxReplicas ?? before.maxReplicas,
  metrics: [
    { type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: updates.cpuTarget ?? before.cpuTarget } } },
    { type: 'Resource', resource: { name: 'memory', target: { type: 'Utilization', averageUtilization: updates.memoryTarget ?? before.memoryTarget } } },
  ],
} })

export function createCrudDomain({ aliangTag, currentCluster, namespaceList, fetchWorkload, generateYAML, generateExtraYAML }) {
  async function remoteDelete(path, list, matchFn, label) {
    const idx = list.value.findIndex(matchFn)
    const backup = idx !== -1 ? list.value[idx] : null
    if (idx !== -1) list.value.splice(idx, 1)
    try {
      await api.k8s(path, { method: 'DELETE' })
    } catch (e) {
      if (backup) list.value.splice(idx, 0, backup)
      notify('error', i18n.global.t('store.deleteFailedWithLabel', { label: label || i18n.global.t('store.resource'), msg: e.message || i18n.global.t('store.permissionDeniedOrNotFound') }))
    }
  }

  // 远端创建：用 generateYAML 生成清单 → server-side apply → 刷新对应列表
  async function remoteCreate(yamlStr, label, refreshFn) {
    try {
      await api.applyYaml(yamlStr)
      if (refreshFn) await refreshFn()
      notify('success', i18n.global.t('store.created', { label }))
      return { ok: true }
    } catch (e) {
      notify('error', i18n.global.t('store.createFailed', { label, msg: e.message || i18n.global.t('store.checkYamlPerm') }))
      return { ok: false }
    }
  }

  // 重新拉取某类资源列表（集群范围），创建后用于回填真实状态
  async function refetch(path, list, mapper) {
    try {
      const data = await api.k8s(`${path}?limit=500`)
      list.value = (data.items || []).map(mapper)
    } catch (e) { console.warn('[refetch] 刷新失败:', path, e?.message || e) }
  }

  // 远端结构化更新：用更新后的对象重新生成清单并 server-side apply（与 YAML 编辑器同链路）。
  // 适用于 generateYAML 无损的资源；失败回滚本地并提示。Workload 浅编辑等用 remotePatch 定点 PATCH。
  // {ok} 契约（与 remoteCreate/remoteDeletePath 对齐）：失败吞异常（内部已 toast）但必须返回 {ok:false}，
  // 调用方（如 NsServiceDetail.saveAddPort）据此决定关弹窗/报成功，不再无条件成功。
  async function remoteUpdate(yamlStr, label, rollbackFn) {
    try {
      await api.applyYaml(yamlStr)
      notify('success', `${label}${i18n.global.t('common.save')}`)
      return { ok: true }
    } catch (e) {
      notify('error', `${label}${i18n.global.t('store.saveFailed')}：${e.message || i18n.global.t('store.permissionDeniedOrConflict')}`)
      if (rollbackFn) rollbackFn()
      return { ok: false }
    }
  }
  // 远端定点 PATCH（application/merge-patch+json），失败回滚本地并提示;{ok} 契约同 remoteUpdate
  async function remotePatch(path, patch, label, rollbackFn) {
    try {
      await api.k8s(path, { method: 'PATCH', headers: { 'content-type': 'application/merge-patch+json' }, body: JSON.stringify(patch) })
      notify('success', `${label}${i18n.global.t('common.save')}`)
      return { ok: true }
    } catch (e) {
      notify('error', `${label}${i18n.global.t('store.saveFailed')}：${e.message || i18n.global.t('store.permissionDeniedOrNotExist')}`)
      if (rollbackFn) rollbackFn()
      return { ok: false }
    }
  }

  // === CRUD 工厂（全真实数据模型：纯远端 + Vue Query 缓存）===
  // makeCrud 为每类规整资源生成 add/update/delete 三函数：
  // - add: generateYAML → server-side apply → invalidateResource(刷 Vue Query)
  // - update: 从 Vue Query 缓存取当前对象（fromCache）→ merge → remoteUpdate/remotePatch
  //   · beforeSave(updates, cur)：第二参为集群现值——secrets 用「值未变 → 字节不动」保二进制键
  //   · patchFn 资源(HPA)：定向 patch body，不 regenerate 全量 YAML
  //   · 缓存未命中：仅 invalidate（下次有缓存再编辑），不抛
  // - delete: api.k8s DELETE → invalidateResource
  // 集中 await + invalidateResource，结构性消灭 await-race。
  // 网关 Secret 列表掩码形态(与 server/secret-mask.mjs MASK_PATTERN 同形,改一处必同步
  // 另一处):值→'*** (N chars, #sha1-8)',键保留。列表缓存行带掩码值时不可用于写合并
  // (见 update 内守卫),必须视同缓存未命中。
  const MASKED_VALUE = /^\*\*\* \(\d+ chars, #[0-9a-f]{8}\)$/
  const hasMaskedValues = cur => {
    for (const f of ['data', 'binaryData']) {
      const src = cur?.[f]
      if (!src || typeof src !== 'object') continue
      for (const v of Object.values(src)) {
        if (typeof v === 'string' && MASKED_VALUE.test(v)) return true
      }
    }
    return false
  }
  function makeCrud(plural, spec) {
    const { kind, group, resource, namespaced, genType = resource, genExtra = false,
            beforeSave, customYaml, patchFn, sideEffects, skipRemoteUpdate, fetch } = spec
    const genFn = genExtra ? generateExtraYAML : generateYAML
    const itemApi = (name, ns) => namespaced
      ? `${group}/namespaces/${encodeURIComponent(ns)}/${resource}/${encodeURIComponent(name)}`
      : `${group}/${resource}/${encodeURIComponent(name)}`
    const yamlOf = item => customYaml ? customYaml(item) : genFn(genType, beforeSave ? beforeSave(item) : item)

    // 从 Vue Query 缓存取当前对象（all-real-data 的唯一真相源；替代旧 store-ref idxOf）
    const fromCache = (name, ns) => {
      const cid = currentCluster.value || 'cluster'
      const list = queryClient.getQueryData(['cluster', cid, plural]) || []
      return list.find(x => x.name === name && (!namespaced || x.namespace === ns))
    }

    async function add(item) {
      const r = await remoteCreate(yamlOf(item), `${kind}/${item.name}`)
      if (r.ok && sideEffects?.onAdd) sideEffects.onAdd(item) // 失败不触发 sideEffects(修 services 计数漂移)
      invalidateResource(plural)
      return r // { ok } from remoteCreate;失败时已 toast,调用方可据 r.ok 决定后续(见 CreatePvcDialog)
    }
    // {ok} 契约（对齐 add/remove）：调用方必须据 r.ok 决定关弹窗/报成功
    async function update(name, ns, updates) {
      if (skipRemoteUpdate) return { ok: true }
      let cur = fromCache(name, ns)
      // 网关 Secret 列表值掩码(2026-12-13 对抗审查 P0 活体复现):列表行的 data 值是
      // 「长度+指纹」掩码串(键保留),带掩码值的缓存行视同未命中——掩码串进写合并 =
      // labels/annotations 编辑携掩码 data 被 apiserver 拒(非合法 b64,响亮失败,且
      // issue#27 删键 merge-patch 已先成功=服务端已删而 UI 报失败的状态分裂);二进制键
      // b64² 静默腐坏(base 掩码≠透传 b64 → 重编码,b64² 可解码 → stringData → 集群
      // 落 b64²)。fetch-first 单对象 GET 取真值;fetch 也失败则拒绝编辑(fail-closed:
      // 宁可不写,不写垃圾)。
      if (cur && hasMaskedValues(cur)) cur = null
      if (!cur && fetch) cur = await fetch(name, ns).catch(() => null)
      let r
      if (patchFn) {
        r = await remotePatch(itemApi(name, ns), patchFn(name, ns, updates, cur || {}), kind)
      } else {
        if (!cur) { invalidateResource(plural); return { ok: false, skipped: true } }
        // 删除键走 merge-patch 显式 null（issue#27,2026-12-13 活体证实）：SSA 的「省略即剪除」
        // 只对本工具(fieldManager=aliangboard)独家拥有的字段生效——外部工具(kubectl/helm/
        // installer)创建对象的 labels/annotations/data 键被省略 = 静默 no-op(force 不能替
        // 不在 apply 意图里的键主张所有权),前端却 toast「保存成功」。merge-patch 的显式 null
        // 与所有权无关必删(sweepStorageClassDefaults 同款先例)。键级 diff 与值的编码态无关
        // (secrets data b64 照比);只 diff updates 里出现的字段(视图按字段定点提交)。
        // 删键 patch 失败 = 中止不 SSA:主意图(删除)未成,不提交其余改动。
        const deletions = {}
        for (const f of ['labels', 'annotations', 'data']) {
          const next = updates[f], prev = cur[f]
          if (!next || !prev) continue
          const gone = Object.keys(prev).filter(k => !(k in next))
          if (gone.length) deletions[f] = Object.fromEntries(gone.map(k => [k, null]))
        }
        if (Object.keys(deletions).length) {
          const patch = {}
          if (deletions.labels || deletions.annotations) patch.metadata = {}
          if (deletions.labels) patch.metadata.labels = deletions.labels
          if (deletions.annotations) patch.metadata.annotations = deletions.annotations
          if (deletions.data) patch.data = deletions.data
          try {
            await patchSilent(itemApi(name, ns), patch)
          } catch (e) {
            notify('error', `${kind}${i18n.global.t('store.saveFailed')}：${e.message || i18n.global.t('store.permissionDeniedOrConflict')}`)
            invalidateResource(plural)
            return { ok: false }
          }
        }
        // spec 级删键/删项（issue#27 同族，2026-12-13 全局审计「全修 4 个」）：spec 内 map
        // 字段（Service selector / NP podSelector.matchLabels / Quota hard）删键同被 SSA
        // 所有权剪除，与 metadata 同构走显式 null；关联列表字段（Service ports
        // mergeKey=port / SA imagePullSecrets mergeKey=name）删项被省略 = 静默存活，
        // merge-patch 对数组**整体替换**（RFC7386 数组不合并、与所有权无关；mergeKey
        // 仅用于检测被删项）。声明在 RESOURCE_SPECS：specMaps = 字段→spec 内点路径；
        // specArrays = 字段→[点路径, mergeKey]。只 diff updates 里出现的字段（视图定点提交）。
        // patch 失败同 metadata 同款：中止不 SSA（主意图未成，不提交其余改动）。
        const specDeletions = []
        for (const [f, path] of Object.entries(spec.specMaps || {})) {
          const next = updates[f], prev = cur[f]
          if (!next || !prev) continue
          const gone = Object.keys(prev).filter(k => !(k in next))
          if (gone.length) specDeletions.push([path, Object.fromEntries(gone.map(k => [k, null]))])
        }
        for (const [f, [path, mergeKey]] of Object.entries(spec.specArrays || {})) {
          const next = updates[f], prev = cur[f]
          if (!Array.isArray(next) || !Array.isArray(prev)) continue
          const kept = new Set(next.map(e => e?.[mergeKey]).filter(v => v != null))
          if (prev.some(e => e?.[mergeKey] != null && !kept.has(e[mergeKey]))) specDeletions.push([path, next])
        }
        if (specDeletions.length) {
          const patch = { spec: {} }
          for (const [path, body] of specDeletions) {
            const parts = path.split('.')
            let tgt = patch.spec
            for (const seg of parts.slice(0, -1)) tgt = tgt[seg] ??= {}
            tgt[parts[parts.length - 1]] = body
          }
          try {
            await patchSilent(itemApi(name, ns), patch)
          } catch (e) {
            notify('error', `${kind}${i18n.global.t('store.saveFailed')}：${e.message || i18n.global.t('store.permissionDeniedOrConflict')}`)
            invalidateResource(plural)
            return { ok: false }
          }
        }
        const merged = { ...cur, ...(beforeSave ? beforeSave(updates, cur) : updates) }
        // merged 已过 beforeSave（编码态；与 add() 的明文入参不同空间）——远端清单必须直呼底层
        // 生成器，走 yamlOf 会再跑一次 beforeSave → secrets 全量 data 双重编码（issue#15：
        // 集群落 b64²，reveal/消费者拿到 b64¹「保存后变加密值」）。50f9c34c 同型不变式回归。
        // beforeSave 第二参传 cur（集群现值）：secrets 据此「值未变 → 字节不动」，否则视图
        // decodedData 对二进制键的原样透传会被再次编码（8f1af829 ② 的残留面，2026-10-03）。
        r = await remoteUpdate(customYaml ? customYaml(merged) : genFn(genType, merged), kind)
      }
      if (r.ok && sideEffects?.onUpdate) sideEffects.onUpdate(name, ns)
      invalidateResource(plural)
      return r
    }
    async function remove(name, ns) {
      const r = await remoteDeletePath(itemApi(name, ns), `${kind}/${name}`)
      if (r.ok && sideEffects?.onDelete) sideEffects.onDelete(name, ns)
      invalidateResource(plural)
      return r
    }
    return { add, update, delete: remove }
  }

  // 远端删除（工厂专用）：纯 DELETE，无 store ref / 无乐观回滚——Vue Query invalidate 重拉即同步。
  async function remoteDeletePath(path, label) {
    try {
      await api.k8s(path, { method: 'DELETE' })
      return { ok: true }
    } catch (e) {
      notify('error', i18n.global.t('store.deleteFailedWithLabel', { label: label || i18n.global.t('store.resource'), msg: e.message || i18n.global.t('store.permissionDeniedOrNotFound') }))
      return { ok: false }
    }
  }

  const RESOURCE_SPECS = {
    configmaps: { kind: 'ConfigMap', group: '/api/v1', resource: 'configmaps', namespaced: true, genType: 'configmap', fetch: fetchConfigMap },
    secrets: { kind: 'Secret', group: '/api/v1', resource: 'secrets', namespaced: true, genType: 'secret', beforeSave: (s, cur) => (s.data ? { ...s, data: encodeSecretData(s.data, cur?.data) } : s), fetch: fetchSecret },
    pvcs: { kind: 'PVC', group: '/api/v1', resource: 'persistentvolumeclaims', namespaced: true, genType: 'pvc', fetch: fetchPVC },
    services: { kind: 'Service', group: '/api/v1', resource: 'services', namespaced: true, genType: 'service', fetch: fetchService,
      // spec 删键/删项描述符（2026-12-13 同族审计）：selector 删键显式 null;ports 是
      // 关联列表（mergeKey=port）,行字段名 portList → spec.ports,删项走数组整体替换
      specMaps: { selector: 'selector' }, specArrays: { portList: ['ports', 'port'] }, sideEffects: {
      onAdd: svc => { const ns = namespaceList.value.find(n => n.name === svc.namespace); if (ns) ns.services = (ns.services || 0) + 1 },
      onDelete: (_n, ns) => { const nsObj = namespaceList.value.find(n => n.name === ns); if (nsObj) nsObj.services = Math.max(0, (nsObj.services || 0) - 1) },
    } },
    networkpolicies: { kind: 'NetworkPolicy', group: '/apis/networking.k8s.io/v1', resource: 'networkpolicies', namespaced: true, genType: 'networkpolicy', fetch: fetchNetworkPolicy,
      // podSelector 行字段是扁平 matchLabels map,spec 真身在 podSelector.matchLabels;
      // merge-patch 对象递归合并 → 只动 matchLabels,同层的 matchExpressions 原样保全
      specMaps: { podSelector: 'podSelector.matchLabels' } },
    hpas: { kind: 'HPA', group: '/apis/autoscaling/v2', resource: 'horizontalpodautoscalers', namespaced: true, genType: 'hpa', patchFn: hpaPatchFn, fetch: fetchHPA },
    resourcequotas: { kind: 'ResourceQuota', group: '/api/v1', resource: 'resourcequotas', namespaced: true, genType: 'resourcequota', fetch: fetchResourceQuota,
      // hard 含外部工具创建的任意 quota 键(count/*.*)——视图基线保全全量提交,删键显式 null
      specMaps: { hard: 'hard' } },
    limitranges: { kind: 'LimitRange', group: '/api/v1', resource: 'limitranges', namespaced: true, genType: 'limitrange', fetch: fetchLimitRange },
    serviceaccounts: { kind: 'ServiceAccount', group: '/api/v1', resource: 'serviceaccounts', namespaced: true, genType: 'serviceaccount', fetch: fetchServiceAccount,
      // imagePullSecrets 关联列表（mergeKey=name）,删项走数组整体替换
      specArrays: { imagePullSecrets: ['imagePullSecrets', 'name'] } },
    rolebindings: { kind: 'RoleBinding', group: '/apis/rbac.authorization.k8s.io/v1', resource: 'rolebindings', namespaced: true, genType: 'rolebinding', fetch: fetchRoleBinding },
    poddisruptionbudgets: { kind: 'PDB', group: '/apis/policy/v1', resource: 'poddisruptionbudgets', namespaced: true, genType: 'pdb', genExtra: true, fetch: fetchPDB },
    ingresses: { kind: 'Ingress', group: '/apis/networking.k8s.io/v1', resource: 'ingresses', namespaced: true, genType: 'ingress', fetch: fetchIngress },
    // 集群级规整资源 (namespaced:false)：单一 API 端点 + 标准 remoteXxx
    ingressclasses: { kind: 'IngressClass', group: '/apis/networking.k8s.io/v1', resource: 'ingressclasses', namespaced: false, genType: 'ingressclass', fetch: fetchIngressClass },
    runtimeclasses: { kind: 'RuntimeClass', group: '/apis/node.k8s.io/v1', resource: 'runtimeclasses', namespaced: false, genType: 'runtimeclass', fetch: fetchRuntimeClass },
    priorityclasses: { kind: 'PriorityClass', group: '/apis/scheduling.k8s.io/v1', resource: 'priorityclasses', namespaced: false, genType: 'priorityclass', genExtra: true, fetch: fetchPriorityClass },
    clusterrolebindings: { kind: 'ClusterRoleBinding', group: '/apis/rbac.authorization.k8s.io/v1', resource: 'clusterrolebindings', namespaced: false, genType: 'clusterrolebinding', fetch: fetchClusterRoleBinding },
  }
  // 生成并顶替手写（解构到与原函数同名）
  const _crud = {}
  ;(_crud.configmaps = makeCrud('configmaps', RESOURCE_SPECS.configmaps))
  const { add: addConfigMap, update: updateConfigMap, delete: deleteConfigMap } = _crud.configmaps
  ;(_crud.secrets = makeCrud('secrets', RESOURCE_SPECS.secrets))
  const { add: addSecret, update: updateSecret, delete: deleteSecret } = _crud.secrets
  ;(_crud.pvcs = makeCrud('pvcs', RESOURCE_SPECS.pvcs))
  const { add: addPVC, update: updatePVC, delete: deletePVC } = _crud.pvcs
  ;(_crud.services = makeCrud('services', RESOURCE_SPECS.services))
  const { add: addService, update: updateService, delete: deleteService } = _crud.services
  ;(_crud.networkpolicies = makeCrud('networkpolicies', RESOURCE_SPECS.networkpolicies))
  const { add: addNetworkPolicy, update: updateNetworkPolicy, delete: deleteNetworkPolicy } = _crud.networkpolicies
  ;(_crud.hpas = makeCrud('hpas', RESOURCE_SPECS.hpas))
  const { add: addHPA, update: updateHPA, delete: deleteHPA } = _crud.hpas
  ;(_crud.resourcequotas = makeCrud('resourcequotas', RESOURCE_SPECS.resourcequotas))
  const { add: addResourceQuota, update: updateResourceQuota, delete: deleteResourceQuota } = _crud.resourcequotas
  ;(_crud.limitranges = makeCrud('limitranges', RESOURCE_SPECS.limitranges))
  const { add: addLimitRange, update: updateLimitRange, delete: deleteLimitRange } = _crud.limitranges
  ;(_crud.serviceaccounts = makeCrud('serviceaccounts', RESOURCE_SPECS.serviceaccounts))
  const { add: addServiceAccount, update: updateServiceAccount, delete: deleteServiceAccount } = _crud.serviceaccounts
  ;(_crud.rolebindings = makeCrud('rolebindings', RESOURCE_SPECS.rolebindings))
  const { add: addRoleBinding, update: updateRoleBinding, delete: deleteRoleBinding } = _crud.rolebindings
  ;(_crud.poddisruptionbudgets = makeCrud('poddisruptionbudgets', RESOURCE_SPECS.poddisruptionbudgets))
  const { add: addPDB, update: updatePDB, delete: deletePDB } = _crud.poddisruptionbudgets
  ;(_crud.ingresses = makeCrud('ingresses', RESOURCE_SPECS.ingresses))
  const { add: addIngress, update: updateIngress, delete: deleteIngress } = _crud.ingresses
  ;(_crud.ingressclasses = makeCrud('ingressclasses', RESOURCE_SPECS.ingressclasses))
  const { add: addIngressClass, update: updateIngressClass, delete: deleteIngressClass } = _crud.ingressclasses
  ;(_crud.runtimeclasses = makeCrud('runtimeclasses', RESOURCE_SPECS.runtimeclasses))
  const { add: addRuntimeClass, update: updateRuntimeClass, delete: deleteRuntimeClass } = _crud.runtimeclasses
  ;(_crud.priorityclasses = makeCrud('priorityclasses', RESOURCE_SPECS.priorityclasses))
  const { add: addPriorityClass, update: updatePriorityClass, delete: deletePriorityClass } = _crud.priorityclasses
  ;(_crud.clusterrolebindings = makeCrud('clusterrolebindings', RESOURCE_SPECS.clusterrolebindings))
  const { add: addClusterRoleBinding, update: updateClusterRoleBinding, delete: deleteClusterRoleBinding } = _crud.clusterrolebindings

  // === CRUD: Ingress (add/update/delete 已进工厂；updateIngressRules 手写——特殊 PATCH)===
  // 结构化编辑 Ingress 路由规则：入参 flatRules + defaultBackend + tls（可选，issue#21），
  // 用 buildIngressRulesPatch 构造 PATCH body（rules + defaultBackend + tls 一次提交）；
  // defaultBackend===null 时 merge-patch 删除该字段；tls 未传=不碰（②智能追加路径向后兼容），
  // 传数组=整体替换（merge-patch 对数组整体覆盖）、[]→null 删除字段。
  // 单次远端写：PATCH 已携带全量 rules+defaultBackend(+tls)；不再二次 updateIngress——
  // 那条链路走 generateYAML 有损 SSA（单 tls 折叠/无 defaultBackend 会静默剪除多 TLS 条目）。
  // 成功 toast 由调用方负责（④ NsIngressDetail.saveRules / ② NsWorkloadDetail.saveIngressMap 各自 notify）。
  async function updateIngressRules(name, ns, flatRules, defaultBackend = null, tls) {
    const patch = buildIngressRulesPatch(flatRules, defaultBackend, tls)
    await api.k8s(`/apis/networking.k8s.io/v1/namespaces/${encodeURIComponent(ns)}/ingresses/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/merge-patch+json' },
      body: JSON.stringify(patch),
    })
    invalidateResource('ingresses') // Vue Query refetch 恢复缓存真值
  }

  // (ConfigMaps / Secrets / PVCs CRUD 已进工厂)

  // === CRUD: PersistentVolumes（集群级，手写——特殊 patch）===
  async function addPV(pv) {
    return remoteCreate(generateYAML('pv', pv), `PersistentVolume/${pv.name}`, () => invalidateResource('pvs'))
  }
  async function updatePV(name, updates) {
    const cur = await fetchPV(name).catch(() => null)
    if (!cur) { invalidateResource('pvs'); return }
    const patch = buildPVPatch(cur, updates)
    if (!patch) return
    await remotePatch(`/api/v1/persistentvolumes/${encodeURIComponent(name)}`, patch, 'PersistentVolume')
    invalidateResource('pvs') // Storage.vue 的 PV 查询 key 是 'pvs'(旧 'persistentvolumes' 失效打空)
  }
  async function deletePV(name) {
    try {
      await api.k8s(`/api/v1/persistentvolumes/${encodeURIComponent(name)}`, { method: 'DELETE' })
      invalidateResource('pvs')
    } catch (e) {
      notify('error', i18n.global.t('store.deleteFailedWithLabel', { label: `PersistentVolume/${name}`, msg: e.message || i18n.global.t('store.permissionDeniedOrNotFound') }))
    }
  }

  // === CRUD: StorageClasses（集群级）===
  async function addStorageClass(sc) {
    return remoteCreate(generateYAML('storageclass', sc), `StorageClass/${sc.name}`, () => invalidateResource('storageclasses'))
  }
  // === 集群默认不变式(spec §3.3)：sweep 先摘旧默认,失败中止防双默认 ===
  const IC_DEFAULT_KEY = 'ingressclass.kubernetes.io/is-default-class'
  const SC_DEFAULT_SWEEP_KEYS = ['storageclass.kubernetes.io/is-default-class', 'storageclass.beta.kubernetes.io/is-default-class']
  const icPath = name => `/apis/networking.k8s.io/v1/ingressclasses/${encodeURIComponent(name)}`
  const scPath = name => `/apis/storage.k8s.io/v1/storageclasses/${encodeURIComponent(name)}`
  // 静默定点 PATCH:sweep 批量摘注解用,不带 per-call toast,由调用方聚合提示
  async function patchSilent(path, patch) {
    await api.k8s(path, { method: 'PATCH', headers: { 'content-type': 'application/merge-patch+json' }, body: JSON.stringify(patch) })
  }
  // 列表拉取失败 = 无法判定现状默认,必须中止(spec §4 不变式):吞成空列表会漏 sweep → 双默认
  const sweepFetchFailed = e => {
    const error = i18n.global.t('store.defaultSweepFetchFailed', { error: e?.message || i18n.global.t('store.permissionDeniedOrNotFound') })
    notify('error', error) // spec §4:中止必须 toast 明细,调用方无需重复提示
    return { ok: false, error }
  }
  async function sweepStorageClassDefaults(excludeName) {
    let items
    try { items = await fetchStorageClasses() } catch (e) { return sweepFetchFailed(e) }
    const others = (items || []).filter(c => c.default && c.name !== excludeName)
    for (const c of others) {
      const ann = Object.fromEntries(SC_DEFAULT_SWEEP_KEYS.map(k => [k, null]))
      try { await patchSilent(scPath(c.name), { metadata: { annotations: ann } }) } catch { const error = i18n.global.t('store.defaultSweepFailed', { failed: c.name }); notify('error', error); return { ok: false, error } }
    }
    return { ok: true }
  }
  async function updateStorageClass(name, updates) {
    if (updates?.isDefault === true) {
      const sweep = await sweepStorageClassDefaults(name)
      if (!sweep.ok) return sweep
    }
    const cur = await fetchStorageClass(name).catch(() => null)
    if (!cur) { invalidateResource('storageclasses'); return }
    const patch = buildStorageClassPatch(cur, updates)
    if (!patch) return
    await remotePatch(`/apis/storage.k8s.io/v1/storageclasses/${encodeURIComponent(name)}`, patch, 'StorageClass')
    invalidateResource('storageclasses')
  }
  async function promoteIngressClassDefault(name) {
    let items
    try { items = await fetchIngressClasses() } catch (e) { return sweepFetchFailed(e) }
    const others = (items || []).filter(c => c.isDefault && c.name !== name)
    for (const c of others) {
      const patch = buildIngressClassPatch(c, { isDefault: null }) || { metadata: { annotations: { [IC_DEFAULT_KEY]: null } } }
      try { await patchSilent(icPath(c.name), patch) } catch { const error = i18n.global.t('store.defaultSweepFailed', { failed: c.name }); notify('error', error); return { ok: false, error } }
    }
    const r = await remotePatch(icPath(name), { metadata: { annotations: { [IC_DEFAULT_KEY]: 'true' } } }, `IngressClass/${name}`)
    invalidateResource('ingressclasses')
    return r
  }
  async function demoteIngressClassDefault(name) {
    const r = await remotePatch(icPath(name), { metadata: { annotations: { [IC_DEFAULT_KEY]: null } } }, `IngressClass/${name}`)
    invalidateResource('ingressclasses')
    return r
  }
  // 全参数结构化编辑(2026-09-05):fetch 最新单对象 → buildIngressClassPatch 手术 diff → merge-patch。
  // 不走 makeCrud updateIngressClass(经 generateYAML 有损重建,会剪掉 parameters/labels)。
  async function updateIngressClassSpec(name, updates = {}) {
    let cur
    try { cur = await fetchIngressClass(name) } catch { const error = i18n.global.t('store.loadFailed'); notify('error', error); return { ok: false, error } }
    if (!cur) { const error = i18n.global.t('store.permissionDeniedOrNotFound'); notify('error', error); return { ok: false, error } }
    const patch = buildIngressClassPatch(cur, updates)
    if (!patch) return { ok: true }
    const r = await remotePatch(icPath(name), patch, `IngressClass/${name}`)
    invalidateResource('ingressclasses')
    return r
  }
  async function promoteStorageClassDefault(name) {
    const sweep = await sweepStorageClassDefaults(name)
    if (!sweep.ok) return sweep
    const r = await remotePatch(scPath(name), { metadata: { annotations: { [SC_DEFAULT_SWEEP_KEYS[0]]: 'true' } } }, `StorageClass/${name}`)
    invalidateResource('storageclasses')
    return r
  }

  // PriorityClass globalDefault sweep(2026-09-05 审计):字段型集群默认与 IC/SC 注解型同病——
  // 双 globalDefault 会让未指定 priorityClassName 的 Pod 创建被 apiserver 拒。
  // sweep 先于目标写、失败中止防双默认;PC 无损但 sweep 用定点 merge-patch(置 false)与 IC/SC 同构。
  const pcPath = name => `/apis/scheduling.k8s.io/v1/priorityclasses/${encodeURIComponent(name)}`
  async function promotePriorityClassDefault(name) {
    let items
    try { items = await fetchPriorityClasses() } catch (e) { return sweepFetchFailed(e) }
    const others = (items || []).filter(c => c.globalDefault && c.name !== name)
    for (const c of others) {
      try { await patchSilent(pcPath(c.name), { globalDefault: false }) } catch { const error = i18n.global.t('store.defaultSweepFailed', { failed: c.name }); notify('error', error); return { ok: false, error } }
    }
    const r = await remotePatch(pcPath(name), { globalDefault: true }, `PriorityClass/${name}`)
    invalidateResource('priorityclasses')
    return r
  }
  async function deleteStorageClass(name) {
    try {
      await api.k8s(`/apis/storage.k8s.io/v1/storageclasses/${encodeURIComponent(name)}`, { method: 'DELETE' })
      invalidateResource('storageclasses')
    } catch (e) {
      notify('error', i18n.global.t('store.deleteFailedWithLabel', { label: `StorageClass/${name}`, msg: e.message || i18n.global.t('store.permissionDeniedOrNotFound') }))
    }
  }

  // typeHint(可选):调用方已知的 kind(路由 :type/行 type)。K8s 允许同 ns 同名跨 kind
  // (Deployment x + CronJob x)——不带 type 时命中缓存首个(apps 在前),可能删/改错对象
  // (对抗审查 P1)。所有视图调用点应尽量传入;不传保持旧行为兼容。
  async function deleteWorkload(name, ns, typeHint) {
    const wl = await getWorkloadForEdit(name, ns, typeHint)
    const entry = wl && WORKLOAD_API[wl.type]
    if (!entry) { notify('error', i18n.global.t('store.deleteNotSupported', { type: wl?.type || i18n.global.t('store.thisWorkload') })); return false }
    const [gv, plural] = entry
    try {
      await api.k8s(`/apis/${gv}/namespaces/${encodeURIComponent(ns)}/${plural}/${encodeURIComponent(name)}`, { method: 'DELETE' })
      invalidateResource('workloads')
      return true
    } catch (e) {
      // 失败只提示不抛；返回 false 供调用方决定是否跳列表页（NsWorkloadDetail 据此留守）
      notify('error', i18n.global.t('store.deleteFailedWithLabel', { label: i18n.global.t('store.workload'), msg: e.message || i18n.global.t('store.permissionDeniedOrNotFound') }))
      return false
    }
  }

  // 从 Vue Query 缓存或 API 取单个工作负载（all-real-data 真相源；替代旧 workloadList.findIndex）
  async function getWorkloadForEdit(name, ns, typeHint) {
    const cid = currentCluster.value || 'cluster'
    const cached = queryClient.getQueryData(['cluster', cid, 'workloads']) || []
    const hit = cached.find(w => w.name === name && w.namespace === ns && (!typeHint || w.type === typeHint))
    if (hit) return hit
    // 缓存未命中：给定 type 只探该类型;否则逐类型探测(apps 三类在前 + batch 双类,
    // 2026-09-28 issue#16 起 batch 可达)
    const order = typeHint ? [typeHint] : WORKLOAD_PROBE_ORDER
    for (const type of order) {
      try { return await fetchWorkload(type, name, ns) } catch { /* 继续下一个类型 */ }
    }
    return null
  }

  async function updateWorkload(name, ns, updates, typeHint) {
    const cur = await getWorkloadForEdit(name, ns, typeHint)
    if (!cur) { invalidateResource('workloads'); return }
    const entry = WORKLOAD_API[cur.type]
    // 定点 merge-patch：仅改动字段，避免 regenerate 丢失深模板（env/probes/卷）。
    // 2026-09-28 issue#16:batch 双类入编——CronJob 走 schedule/suspend/jobTemplate 面;
    // Job spec 不可变(K8s 拒改 template),仅 metadata 级(labels/tier)可编辑。
    if (!entry) { invalidateResource('workloads'); return }
    const [gv, plural] = entry
    const isCronJob = cur.type === 'CronJob'
    const isJob = cur.type === 'Job'
    const patch = {}
    // labels：合并 tier→layer.aliangboard.io，保留既有 labels（merge-patch 全量回写，故取并集）
    if (updates.labels || updates.tier != null) {
      const labels = { ...(updates.labels || cur.labels || {}) }
      if (updates.tier != null) labels['layer.aliangboard.io'] = updates.tier
      patch.metadata = { labels }
    }
    // 平台编辑自动 tag（managed-by + last-edited）
    const _edittag = aliangTag()
    patch.metadata = patch.metadata || {}
    patch.metadata.labels = { ...(patch.metadata.labels || {}), ..._edittag.labels }
    patch.metadata.annotations = _edittag.annotations
    const spec = {}
    // 副本:仅 Deployment/StatefulSet 有 spec.replicas(DaemonSet 由调度器定,batch 无此语义)
    if (updates.replicas != null && (cur.type === 'Deployment' || cur.type === 'StatefulSet')) {
      const r = Number(String(updates.replicas).split('/')[0])
      if (!Number.isNaN(r)) spec.replicas = r
    }
    // 镜像:Deployment/STS/DS 写 spec.template;CronJob 写 spec.jobTemplate.spec.template;
    // Job 的 spec.template 不可变,跳过(编辑面已禁用镜像输入)。
    if (updates.image && !isJob) {
      const tpl = isCronJob
        ? (cur.raw?.spec?.jobTemplate?.spec?.template || { spec: { containers: [{ name: cur.name, image: cur.image }] } })
        : (cur.raw?.spec?.template || { spec: { containers: [{ name: cur.name, image: cur.image }] } })
      if (tpl.spec?.containers?.[0]) {
        const tpl2 = JSON.parse(JSON.stringify(tpl))
        tpl2.spec.containers[0].image = updates.image
        if (isCronJob) spec.jobTemplate = { spec: { template: tpl2 } }
        else spec.template = tpl2
      }
    }
    // CronJob 专属调度面
    if (isCronJob) {
      if (updates.schedule != null && updates.schedule !== '') spec.schedule = String(updates.schedule).trim()
      if (updates.suspend != null) spec.suspend = Boolean(updates.suspend)
    }
    // 更新策略 + 历史版本上限:Deployment 专属 spec(STS/DS 用 updateStrategy 语义不同;
    // 旧实现无条件塞给全部类型,2026-09-28 收敛)
    if (cur.type === 'Deployment') {
      if (updates.strategy) {
        spec.strategy = { type: updates.strategy }
        if (updates.strategy === 'RollingUpdate') {
          const ru = {}
          if (updates.maxSurge != null && updates.maxSurge !== '') ru.maxSurge = updates.maxSurge
          if (updates.maxUnavailable != null && updates.maxUnavailable !== '') ru.maxUnavailable = updates.maxUnavailable
          if (Object.keys(ru).length) spec.strategy.rollingUpdate = ru
        }
      }
      if (updates.revisionHistoryLimit != null && updates.revisionHistoryLimit !== '') spec.revisionHistoryLimit = Number(updates.revisionHistoryLimit)
    }
    if (Object.keys(spec).length) patch.spec = spec
    if (Object.keys(patch).length) {
      await remotePatch(`/apis/${gv}/namespaces/${encodeURIComponent(ns)}/${plural}/${encodeURIComponent(name)}`, patch, i18n.global.t('store.workload'))
    }
    invalidateResource('workloads')
  }

  // 深度编辑工作负载的 Pod 模板（image/env/resources/probes/nodeSelector 等）：
  // 入参 template 为完整的 pod template 对象（深克隆后由视图修改）。
  // 远端 PATCH spec.template（全量 merge-patch，安全）；本地合并并刷新 image。仅 Deployment/StatefulSet/DaemonSet。
  // 就地修改任意资源的分层（NsLayers 用）：写 layer.aliangboard.io label 并本地即时反映。
  // 取当前 labels 再合并后全量回写，避免 merge-patch 下 labels 对象被替换而丢其它键。
  return {
    remoteDelete, remoteCreate, refetch, remoteUpdate, remotePatch, remoteDeletePath,
    addConfigMap, updateConfigMap, deleteConfigMap, addSecret, updateSecret, deleteSecret,
    addPVC, updatePVC, deletePVC, addService, updateService, deleteService,
    addNetworkPolicy, updateNetworkPolicy, deleteNetworkPolicy, addHPA, updateHPA, deleteHPA,
    addResourceQuota, updateResourceQuota, deleteResourceQuota, addLimitRange, updateLimitRange, deleteLimitRange,
    addServiceAccount, updateServiceAccount, deleteServiceAccount, addRoleBinding, updateRoleBinding, deleteRoleBinding,
    addPDB, updatePDB, deletePDB, addIngress, updateIngress, deleteIngress,
    addIngressClass, updateIngressClass, deleteIngressClass, addRuntimeClass, updateRuntimeClass, deleteRuntimeClass,
    addPriorityClass, updatePriorityClass, deletePriorityClass, addClusterRoleBinding, updateClusterRoleBinding, deleteClusterRoleBinding,
    updateIngressRules, addPV, updatePV, deletePV, addStorageClass, updateStorageClass, deleteStorageClass,
    promoteIngressClassDefault, demoteIngressClassDefault, promoteStorageClassDefault,
    promotePriorityClassDefault,
    updateIngressClassSpec,
    deleteWorkload, getWorkloadForEdit, updateWorkload,
  }
}
