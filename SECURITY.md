# 安全报告 / Security reports

请在目标 Fork 的 GitHub Security 页面使用 **Report a vulnerability** 向维护者私下报告。若入口尚未开放，仅在公开 Issue 中询问私下联系渠道，不要公开复现细节。请在最新正式标签上用临时仓和合成数据复核。

提供版本、平台、模式、期望和实际行为、最小复现步骤及经过人工复核的脱敏统计。删除真实仓库路径、会话标识、凭据、用户代码和个人信息。不要上传原始 JSONL、补丁、契约、运行目录或完整诊断包。

工作树共享 Git 元数据，验证命令具有本机执行权限。遇到异常写回或越权，请暂停派工、撤销相应信任并离线保存现场。检查索引、日志和备份，二次修改冲突时不要强制覆盖。若怀疑凭据暴露，请在对应服务撤销并轮换。

Use **Report a vulnerability** on this fork's Security page if available. Otherwise request a private contact without disclosing details. Include the affected version, platform, mode and a minimal synthetic reproduction. Share only reviewed, redacted counts. Stop dispatch, revoke affected trust and preserve evidence locally. Rotate any exposed credentials at their provider.
