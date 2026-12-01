# 块工具

`block` 提供 16 个块级动作。

| 用途 | 动作 |
| --- | --- |
| 创建或编辑 | `insert`、`prepend`、`append`、`update`、`replace`、`move` |
| 读取内容 | `get_kramdown`、`batch_kramdown`、`get_children`、`dom` |
| 引用与属性 | `transfer_references`、`set_attrs`、`get_attrs` |
| 元数据 | `info`、`breadcrumb`、`docs_info` |

修改前读取目标，修改后重新回读。启用严格安全写入时，按动作 schema 使用 `validateOnly` 返回的请求编号或哈希凭据。`move` 执行前由服务端建立恢复点。

块删除、折叠、最近更新流、字数辅助和日记快捷动作均不再暴露。

### 列表与表格编辑

`block.replace` 可以使用列表或列表项作为范围，首条旧文须唯一定位一个内部段落。预检和写入回执报告实际段落 ID。单张表格可用 `block.update` 提交完整 Markdown，内核预检须解析成一张表格。段落更新须保持单块；新增多个块用 `block.insert`。
