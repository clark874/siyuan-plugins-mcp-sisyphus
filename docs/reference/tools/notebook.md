# notebook

This tool reads notebooks, configuration, top-level documents, and notebook permissions.

Use the plugin Permissions settings to change notebook access.

Related pages:

- [Permissions](../permissions.md)
- [Common Tasks](../common-tasks.md)

## Common Actions

| Action | Required Fields | Permission | Notes |
|--------|-----------------|------------|------|
| `list` | none | none | List all notebooks |
| `get_conf` | `notebook` | read | Read notebook config |
| `get_permissions` | none or `notebook` | none | Inspect permissions |
| `get_child_docs` | `notebook` | read | Root child docs |

## Safety Rules

- Create, delete, or configure notebooks using the SiYuan interface.

## Examples

MCP:

```json
{ "action": "list" }
```

```json
{ "action": "get_permissions", "notebook": "<id>" }
```

CLI:

```bash
siyuan notebook list
siyuan notebook get-permissions --notebook <id>
```
