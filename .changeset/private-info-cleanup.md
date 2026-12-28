---
'@diy-agent/agent': patch
'@diy-agent/agent-runtime': patch
'@diy-agent/tools': patch
'@diy-agent/log': patch
'@diy-agent/rpc': patch
'@diy-agent/llm-provider': patch
'@diy-agent/agent-ui': patch
'@diy-agent/entity-chat': patch
'@diy-agent/ui-shadcn': patch
'@diy-agent/workbench-shell': patch
'@diy-agent/app-diy': patch
'@diy-agent/diy': patch
---

**公开仓私有信息清理（批 13 / u47）**：发版工作流与文档去掉私有域名 / 对象存储账户端点 / 桶名，改为 secret 注入与泛称；`DIR_SUGGESTIONS` 不再内置具体本机仓库路径（改为空数组，由用户自行填写）；文档、测试夹具与注释中的私有仓库名、本机用户名路径改占位或通用名称。
