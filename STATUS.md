# dsh-memory · 当前状态

- **阶段**：进行中（未安装到任何 profile）
- **最近更新**：2026-11-05 17:15
- **现在能做什么**：源码已真实使用 `@deepseek-ai/dsh-tools` 的 `defineTool` 与 `@deepseek-ai/schemastery` 的 `Config`；9 个测试文件 73 条全绿；Host 上还没验证过。

## 已做

- 从 `archive\dsh-memory\dsh-memory_2026-11-05_16-30-56\` 复制 30 个文件（代码 + 测试 + README/STATUS/OPERATIONS）。
- `package.json` 增加：
  ```json
  "peerDependencies": {
    "@deepseek-ai/dsh-tools": "0.2.1-rc.5",
    "@deepseek-ai/schemastery": "3.18.5"
  }
  ```
- `src\tools.js` 四个工具改 `defineTool`：参数换成 DSL（`required: true` 写在字段上），`output.schema` 用 `{ type: 'json' }`。
- `src\schema.js` 新增 `Config`，13 个字段的默认值直接引用 `src\config.js` 的 `DEFAULTS`；`index.js` 重新导出。
- 为本地测试安装 19 个 `devDependencies`（`dsh-tools` 的静态导入闭包），`pnpm-lock.yaml` 一并入库。
- 测试：`tools.test.mjs` 改 await 并新增“缺必填参数被拦下”；`modules.test.mjs` 新增“Config 默认值与 DEFAULTS 一致”。
- 证据：`records\dsh-memory_2026-11-05_16-49-32\evidence\tests.txt`（9 文件 / 74 条 / 0 失败）。
- 浏览器半边 `client.js` 按内置插件（shell / agent-loop）写法重做：11 个运行期字段改 `.volatile()`，页面经 `ctx.configForms.whileServed` 注册到 `plugins.item`；`resolveConfig` 统一解包 volatile 引用。记录见 `records\dsh-memory_2026-11-05_16-49-32\notes\config-page.md`。

## 还差什么

1. **配置页未验证**：`client.js` 还没在真实页面上跑过；命名空间 id、卡片是否出现、保存是否被接受都要装上去看。
2. **保存后要重载才生效**：插件在激活时快照配置，`form.mutate` 只更新 Host 的引用，不改变已运行实例的行为；需要 `set_plugin false → true` 或重启。
3. **Host 未验证**：按决定这次不装 profile，所以 `peer` 映射是否真的命中运行时那一份，只有静态依据，没有实测。
2. **版本耦合未定策略**：peer 写死 `0.2.1-rc.5`，DSH 升级后会被兼容性预检拦下，需要改这里或改用 `engines.dsh`。
3. **工具行为有变化**：`defineTool` 会先校验参数（缺必填直接报 `INVALID_ARGS`），参数对象也不再封闭（没有 `additionalProperties: false`）。模型侧体验需要装上去才能观察。

## 怎么验

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
$pnpm = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
cd projects\dsh-memory\dsh-memory_2026-11-05_16-49-32
& $node $pnpm install --store-dir ..\..\..\scratch\pnpm-store
& $node test\modules.test.mjs
# 9 个文件逐个跑，别用 node --test（沙箱下 EPERM）
```

清单：

1. `& $node -e "import('./index.js').then(m=>console.log(typeof m.Config))"` 输出 `function`。
2. `& $node -e "import('@deepseek-ai/dsh-tools').then(m=>console.log(typeof m.defineTool))"` 输出 `function`。
3. 9 个测试文件退出码都是 0（`capture.test.mjs` 的 stderr 里 `disk full` 是故意模拟）。
4. 若以后装进 profile：`plugin_manager { action: "list_plugins" }` 中 `@local/dsh-memory` 为 enabled 且无 failed，日志出现 `[dsh-memory] ready`。

## 风险 / 已知问题

- **peer 只在 linked 目录生效**：本插件若以 `link:` 装进 profile，`@deepseek-ai/*` 靠 `peerDependencies` 映射到运行时那一份；若改成 registry 安装则走 profile 层拦截，两条路径行为不同。
- **不要加 `dependencies`**：会落一份物理副本，`autoInstallPeers: false` 下缺 peer，反而更糟。
- **devDependencies 只是测试环境**：Host 不安装它们；如果误以为它们会被打包，会得到错误结论。
- **副本与运行版分离**：本目录改动不会影响 `Documents\deepseek-harness-plugins\dsh-memory`，也不会影响正在使用的记忆库。
- **Config 默认值与 DEFAULTS 双源**：靠 `test/modules.test.mjs` 的用例防漂移，改字段时要两处一起改（schema 里引用 DEFAULTS，实际只有一处数值）。