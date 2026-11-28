<p align="center"><img src="assets/logo/matriarch-logo-256.png" width="128" alt="Matriarch"></p>

# Matriarch

团队 Agent 共享记忆系统：一个成员踩过的坑，全团队（人和 Agent）不再踩。

## CI 检查规则

`matriarch rules export` 导出本项目的检查规则（含人类确认过的误报位置，CI 会跳过同一处）；CI 里运行
`matriarch check --ci --rules .matriarch/rules.json [--budget <毫秒>]`（不需要登录，默认预算 120 秒）。

退出码：`0` 扫完且无命中；`1` 有命中；`2` 用法或规则文件错误；`3` 没扫完（超出预算）——没扫完时绝不会输出"未发现已知的坑"，请加大 `--budget`。
