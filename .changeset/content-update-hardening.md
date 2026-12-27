---
'@diy-agent/diy': patch
'@diy-agent/app-diy': patch
'@diy-agent/diy-runtime': patch
'@diy-agent/diy-maintenance': patch
---

**内容更新硬化（#244）**：integrity 缺失/格式不认识/算法不支持（收紧到 sha512/sha256）一律拒绝安装（元数据坏则换下一个 registry）；服务端启动发现库里有当前代码不认识的迁移记账（内容回滚后库比代码新）时拒绝启动并落可读错误给壳展示，壳侧失败回滚指针并重启旧内容、错误文案写清回滚结果（复用迁移前自动备份）；自写 ustar 解包补安全边界（symlink/hardlink/特殊类型/重复/截断/超长路径/数量与体积上限 fail closed，pax global 显式忽略，pax path/size 单条目生效，mode 去 setuid/setgid/sticky）。
