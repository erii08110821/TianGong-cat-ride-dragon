# 天工 · 猫猫骑龙修改声明

Copyright (C) 2026 jlxzl

上游为 [jlxzl/TianGong](https://github.com/jlxzl/TianGong)，基线 `v1.0.1`，记录的上游提交为 `05cba78bdd0aca128de8af00f100f569b769ed3f`。本地 ZIP 快照的初始化提交与上游提交不同。真实历史重放与平台实证须在对应环境核验。

修改者为 [erii08110821/TianGong-cat-ride-dragon](https://github.com/erii08110821/TianGong-cat-ride-dragon) 维护者。

- 2026-12-17 引入 Codex CLI 适配、派工与审查、回滚、策略、设置及独立更新源。
- 2026-12-18 增加 Git 工作树隔离写回、蓝图切片授权与独立验收、运行状态和诊断、CI 与分发校验。
- 2026-12-19 将首发验收范围限定为 Windows，使用 Node 24 全测与 Node 22.13.0 核心验证。
- 2026-12-19 补齐历史重放、真实 CLI 验收入口、锁文件与首发说明检查。

保留上游署名与根目录 [GPL-3.0-only](LICENSE)。独立 [核心源码及 MIT 声明](packages/cat-ride-dragon/LICENSE) 属于 cat-ride-dragon contributors。核心仅使用 Node 内置模块与注入的能力，和天工胶水合并后的插件整体按 GPL-3.0-only 分发。安装包的 README 保留核心许可全文。

分发时请随相同标签提供完整对应源码、构建和安装脚本、许可与修改记录。ZIP 是手动安装包，bundle 及其 SHA256 用于更新。请从相同版本的源码归档查阅 [变更记录](CHANGELOG.md) 和 [上游映射](docs/upstream-map.md)。
