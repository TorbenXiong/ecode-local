---
name: ecode-local
description: 在 Ecode Local 工作区按符号查找 API、组件和表单字段，或通过扩展 CLI 查询环境、同步源码和管理发布。
---

# Ecode Local

## 编写或解释源码

从当前源码用到的对象、组件或字段开始，在下表对应文件内搜索。读取命中的签名、注释和引用类型即可。公共文件位于 `.ecode-local/common/ecode-ai/`，环境文件位于根 `AGENTS.md` 指定的项目知识目录。

| 需要确认 | 文件 | 检索范围 |
| --- | --- | --- |
| `ecodeSDK`、`WfForm`、`ModeForm`、`ModeList` 成员 | 公共 `ecode-globals.d.ts` | 在目标接口（如 `interface WfFormApi {`）中定位方法，核对参数和返回类型。同名方法可能属于多个对象。 |
| `ecCom`、`antd` 组件及 props | 公共 `ecode-components.d.ts` | 在对应命名空间查组件的 props 接口，再查属性及其引用类型，例如 `EcComWeaTableProps` 的 `columns`。 |
| 表单字段的含义或标识 | 环境 `workspace-form-metadata.md` | 以源码相对工作区根目录的路径匹配“关联源码”，在对应表单的 `main` 或指定 `detail_N` 表中查字段。 |
| 项目内 `setCom/getCom` 的定义或引用 | 环境 `workspace-components.md` | 匹配组件名和 `appId`，按命中的文件和行号查看源码。 |

声明为 `unknown` 或项目知识缺项时，核对当前环境的已有调用，并说明仍未确认的部分。平台兼容性及编码示例见[编码指南](../../ecode-ai-guide.md)。

## 调用扩展

扩展操作只通过工作区 CLI 执行，由扩展处理内部请求、凭据、冲突检查、编译及写后验证。按[操作接口](references/actions.md)中对应 action 的参数和授权范围执行，用户要求只读时仅使用“只读操作”。

```text
node .ecode-local/common/ecode-ai/skills/ecode-local/scripts/ecode-agent.cjs <action> [参数]
```

同步操作前用 `getState` 查看已知状态，需要核对远端时用 `refreshChanges`。生命周期操作依照[状态决策](references/actions.md#状态决策)，先用 `getLifecycleState` 取得目标路径和状态。以 CLI 输出的 JSON 判定结果。`pending` 或超时 `unknown` 时只用原请求 ID 续查。
