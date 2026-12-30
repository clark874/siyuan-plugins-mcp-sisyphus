# 文档工具

`document` 提供 14 个文档级动作。

| 用途 | 动作 |
| --- | --- |
| 创建或组织 | `create`、`rename`、`move`、`reorder`、`duplicate` |
| 解析与浏览 | `lookup`、`get_child_blocks`、`get_child_docs`、`list_tree`、`search_docs` |
| 读取或设置元数据 | `get_doc`、`get_outline`、`get_insertion_points`、`set_attr`、`export_markdown` |

使用 `lookup` 区分稳定 ID、笔记本内人类可读路径和 `.sy` 存储路径；回读优先使用稳定 ID。`move` 须通过严格预检，由服务端建立恢复点后执行。

`duplicate` 原生复制同笔记本的普通文档，预检检查写权限和受管标识，执行后核验副本。`export_markdown` 使用思源导出规则返回文本，工作区有不可读笔记本时使用受控的 `get_doc`。

## 查找章节插入位置

`document(action="get_insertion_points", id="<根文档 ID>")` 返回每个二级标题、直属块数和 `previousID`。子标题与正文按在文档中的实际顺序计入该节，列表和容器各占一个直属块。空节的锚点是标题自身。将 `previousID` 传给 `block.insert`，即可在该节末尾插入同级块。

`get_outline` 支持 `limit`，按大纲顺序限制返回的标题总数，子标题计入。返回保留层级，并报告 `headingCount`、`returnedHeadingCount` 和 `omittedHeadingCount`。省略该参数时返回完整树。

## 单次 Markdown 导出

思源 3.9.1 可在 `export_markdown` 指定 `refMode`（2 思源块链接、3 锚文本、4 锚链接与脚注）、`embedMode`（0 原内容、1 引用格式）及 `yfm`（是否包含 YAML 文档头）。省略参数沿用原有导出行为。导出可能展开跨文档内容，仍需所有已列笔记本可读。

## 跨项目迁移

同一笔记本内，使用 `move` 时同时给出 `sourceProjectId`、`targetProjectId`、单个原文档的 `fromIDs` 数组和目标中枢的 `toID`。先传 `validateOnly=true` 检查 `projectMove` 中的文档、块、引用和归属变更数。确认后携带预检凭据提交原请求。

默认只更新已归属原项目的来源和知识字段。明确传入 `registerMissingSources=true` 才补登记无归属文档。保留历史溯源与数据库绑定。嵌套中枢、进度投影、跨项目核验冲突和不明归属会阻止迁移。省略项目参数时只移动文档。

移动和更新归属由两个内核操作完成。若回执未确认，请按原请求号、恢复点与目标路径核对实际状态，勿重复提交移动。严格写入的同机互斥需要所有参与网关升级并可使用回环端口 36807。
