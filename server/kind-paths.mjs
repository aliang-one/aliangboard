// kind → API 路径的单一事实源(2026-08-26 根治「不支持的 kind」第二轮)。
// 历史:此文件原先只有 @-mention 用的 KIND_API_PATH 函数表,index.mjs(WB list/get)、
// api-key-tools.mjs(LIST/GET_PATH)、workbench-projects.mjs(KIND_PATH)各持一份拷贝,
// 漂移过两次(routes 缺 6 个 SP3 kind;api-key LIST 6 vs GET 15)。现全部改为
// import 本表派生函数;kindAlias.CANICAL_KINDS 也由本表 keys 派生——加 kind 只改这里。
// ns: true = namespaced(路径含 /namespaces/<ns>/);false = 集群级(忽略 ns)。
// kind: 单数规范 kind(与 discovery item.kind 同形)。issue#24 起兼作 apply 静态兜底表
// 派生源——discovery 不可用/不可解析时,apply-yaml 按 prefix|kind 反查资源名与 ns 语义。
export const KIND_API = {
  // core
  pods: { prefix: '/api/v1', ns: true, kind: 'Pod' },
  services: { prefix: '/api/v1', ns: true, kind: 'Service' },
  configmaps: { prefix: '/api/v1', ns: true, kind: 'ConfigMap' },
  secrets: { prefix: '/api/v1', ns: true, kind: 'Secret' },
  endpoints: { prefix: '/api/v1', ns: true, kind: 'Endpoints' },
  limitranges: { prefix: '/api/v1', ns: true, kind: 'LimitRange' },
  resourcequotas: { prefix: '/api/v1', ns: true, kind: 'ResourceQuota' },
  serviceaccounts: { prefix: '/api/v1', ns: true, kind: 'ServiceAccount' },
  persistentvolumeclaims: { prefix: '/api/v1', ns: true, kind: 'PersistentVolumeClaim' },
  namespaces: { prefix: '/api/v1', ns: false, kind: 'Namespace' },
  nodes: { prefix: '/api/v1', ns: false, kind: 'Node' },
  persistentvolumes: { prefix: '/api/v1', ns: false, kind: 'PersistentVolume' },
  // apps / batch
  deployments: { prefix: '/apis/apps/v1', ns: true, kind: 'Deployment' },
  statefulsets: { prefix: '/apis/apps/v1', ns: true, kind: 'StatefulSet' },
  daemonsets: { prefix: '/apis/apps/v1', ns: true, kind: 'DaemonSet' },
  replicasets: { prefix: '/apis/apps/v1', ns: true, kind: 'ReplicaSet' },
  cronjobs: { prefix: '/apis/batch/v1', ns: true, kind: 'CronJob' },
  jobs: { prefix: '/apis/batch/v1', ns: true, kind: 'Job' },
  // networking / storage / autoscaling / policy / rbac
  ingresses: { prefix: '/apis/networking.k8s.io/v1', ns: true, kind: 'Ingress' },
  networkpolicies: { prefix: '/apis/networking.k8s.io/v1', ns: true, kind: 'NetworkPolicy' },
  storageclasses: { prefix: '/apis/storage.k8s.io/v1', ns: false, kind: 'StorageClass' },
  horizontalpodautoscalers: { prefix: '/apis/autoscaling/v2', ns: true, kind: 'HorizontalPodAutoscaler' },
  poddisruptionbudgets: { prefix: '/apis/policy/v1', ns: true, kind: 'PodDisruptionBudget' },
  roles: { prefix: '/apis/rbac.authorization.k8s.io/v1', ns: true, kind: 'Role' },
  rolebindings: { prefix: '/apis/rbac.authorization.k8s.io/v1', ns: true, kind: 'RoleBinding' },
  clusterroles: { prefix: '/apis/rbac.authorization.k8s.io/v1', ns: false, kind: 'ClusterRole' },
  clusterrolebindings: { prefix: '/apis/rbac.authorization.k8s.io/v1', ns: false, kind: 'ClusterRoleBinding' },
}

const enc = encodeURIComponent

// list 路径:ns-scoped 且给了 ns → 收窄到该 ns;否则集群级列表。未知 kind → null。
export function listApiPath(kind, ns) {
  const e = KIND_API[kind]
  if (!e) return null
  return e.ns && ns ? `${e.prefix}/namespaces/${enc(ns)}/${kind}` : `${e.prefix}/${kind}`
}

// get 路径:ns-scoped → /namespaces/<ns>/<kind>/<name>;集群级忽略 ns。未知 kind → null。
export function getApiPath(kind, ns, name) {
  const e = KIND_API[kind]
  if (!e) return null
  return e.ns ? `${e.prefix}/namespaces/${enc(ns)}/${kind}/${enc(name)}` : `${e.prefix}/${kind}/${enc(name)}`
}

// 集群级 kind 判定(KIND_API 路径形状单源派生):true = 无 namespace 的 kind(nodes/PV/
// storageclasses/clusterroles…)。2026-09-07 审计 F5:ref-fetch.refAllowed 借此把集群级
// ref 分流到 clusterWide 授权门(伪造 ref.namespace 不能再借 ns 授权越权);调用方须先
// normalizeKind(本函数只认规范复数键,与 listApiPath/getApiPath 同约定)。
export function isClusterScopedKind(kind) {
  const e = KIND_API[kind]
  return !!e && !e.ns
}
