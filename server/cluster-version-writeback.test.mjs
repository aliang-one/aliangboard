// 集群版本回写自愈(2026-12-13 issue#26 修复):
// clusters.version 列只在建集群时探活写入,此后无任何 UPDATE 路径——集群升级后
// /api/my-clusters(集群管理页/侧栏切换列表/用户中心卡片)永远回显建表旧版本,
// 只有侧栏「当前集群」(connect 响应活探测)显示新版本,两处自相矛盾。
// 修复:connect-cluster 活探测分支顺手回写 DB(unknown 不写,探活失败不抹已知值),
// 所有关键侧栏读方下轮拉取即对齐。
// 活网关端到端:假 apiserver 的 gitVersion 可变——建集群种 v1.30.1 → 翻到 v1.37.3 →
// connect-cluster → my-clusters 必须回新版本。
import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ADMIN_PW = 'x'.repeat(12)

test('connect-cluster 活探测到新版本 → 回写 clusters.version → my-clusters 对齐', { timeout: 60000 }, async t => {
  // gitVersion 可变的假 apiserver
  let gitVersion = 'v1.30.1'
  const apisrv = createServer((req, res) => {
    if (req.url === '/version') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ gitVersion })); return }
    res.writeHead(404); res.end('{}')
  })
  await new Promise(r => apisrv.listen(0, '127.0.0.1', r))
  t.after(() => new Promise(r => apisrv.close(r)))
  const api = `http://127.0.0.1:${apisrv.address().port}`

  const GW_PORT = 31100 + Math.floor(Math.random() * 2000)
  const DIR = mkdtempSync(join(tmpdir(), 'ver-wb-'))
  const gw = spawn(process.execPath, ['server/index.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(GW_PORT), ALIANG_DB: join(DIR, 'o.db'),
      ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: ADMIN_PW,
      ALIANG_STATIC_DIR: DIR, ALIANG_WORKBENCH_DIR: join(DIR, 'wb') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => { gw.kill('SIGKILL'); rmSync(DIR, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${GW_PORT}`
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) break } catch { /* 未就绪 */ }
    await new Promise(r => setTimeout(r, 100))
  }
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: ADMIN_PW }) })
  const ptok = (await login.json()).token
  const json = (method, path, body) => fetch(`${base}${path}`, {
    method, headers: { 'content-type': 'application/json', 'x-platform-token': ptok }, body: body ? JSON.stringify(body) : undefined })

  // ① 建集群:建表探活种入 v1.30.1(旧行为,即 issue 报告里的「加入集群时的版本」)
  const created = await (await json('POST', '/api/admin/clusters', { name: 'upgraded', authMethod: 'token', apiServer: api, token: 'fake-token' })).json()
  assert.equal(created.cluster.version, 'v1.30.1')
  const id = created.cluster.id

  // ② 集群升级:apiserver 翻到 v1.37.3(k3s 报告人场景)
  gitVersion = 'v1.37.3'

  // ③ 连接:connect-cluster 活探测命中新版本 → 回写 DB
  const conn = await (await json('POST', '/api/connect-cluster', { clusterId: id })).json()
  assert.equal(conn.cluster.version, 'v1.37.3')   // 连接响应本就带新版本(侧栏此前唯一的新鲜源)

  // ④ 修复主断言:my-clusters(集群管理页/切换列表数据源)不再回显建表旧版本
  const my = await (await json('GET', '/api/my-clusters')).json()
  assert.equal(my.clusters[0].version, 'v1.37.3')
})
